import { readFileSync } from "node:fs";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";

/** Pi's argument placeholders: `$1`, `$@`, `$ARGUMENTS`, `${1:-x}`, `${@:2}`. */
const PLACEHOLDER = /\$\{(?:\d+|ARGUMENTS|@):-[^}]*\}|\$\{@:\d+(?::\d+)?\}|\$(?:ARGUMENTS|@|\d+)/gu;

/** A slash command from `pi.getCommands()`, only the fields read here. */
interface CommandInfo {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo?: Readonly<{ path?: string }>;
}

/** A command the user typed, waiting for the message Pi expands it into. */
interface TypedCommand {
  readonly text: string;
  readonly expandedFrom: (text: string) => boolean;
}

/**
 * Whether `text` fits a template with every placeholder standing for any run of text.
 *
 * @param text - The expanded message.
 * @param literals - The template's text between placeholders.
 * @returns {boolean} True when the literals appear in order, anchored at both ends.
 */
function fitsTemplate(text: string, literals: readonly string[]): boolean {
  const first = literals[0] ?? "";
  const last = literals.at(-1) ?? "";
  if (literals.length === 1) return text === first;
  if (!text.startsWith(first) || text.length < first.length + last.length) return false;
  let at = first.length;
  for (const literal of literals.slice(1, -1)) {
    const found = text.indexOf(literal, at);
    if (found === -1) return false;
    at = found + literal.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/**
 * Recognizes the message a prompt template expands into, from the template file.
 *
 * @param path - The template's file.
 * @returns {((text: string) => boolean) | undefined} The test, or nothing when the file won't read.
 */
function templateTest(path: string): ((text: string) => boolean) | undefined {
  let body: string;
  try {
    body = stripFrontmatter(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  const literals = body.split(PLACEHOLDER);
  return (text) => fitsTemplate(text, literals);
}

/**
 * How to recognize what Pi makes of a typed slash command.
 *
 * @param text - The raw input.
 * @param commands - Pi's slash commands.
 * @returns {((text: string) => boolean) | undefined} The test, or nothing for other commands.
 */
function expansionTest(
  text: string,
  commands: readonly CommandInfo[],
): ((text: string) => boolean) | undefined {
  const name = /^\/(\S+)/u.exec(text)?.[1];
  const command = commands.find((candidate) => candidate.name === name);
  if (command?.source === "skill") {
    const opening = `<skill name="${command.name.slice("skill:".length)}" location="`;
    return (expanded) => expanded.startsWith(opening);
  }
  const path = command?.sourceInfo?.path;
  return command?.source === "prompt" && path !== undefined ? templateTest(path) : undefined;
}

/** Swaps an expanded prompt template or skill back to the command the user typed. */
export interface TypedCommands {
  /** Note a raw input before Pi expands it. */
  readonly typed: (text: string, commands: readonly CommandInfo[]) => void;
  /** The command behind a user message, or the message's own text when none fits. */
  readonly original: (text: string) => string;
  /** Forget commands whose expansion never came. */
  readonly clear: () => void;
}

/**
 * Typed commands matched to expansions by content, since a steer overtakes a follow-up.
 *
 * @returns {TypedCommands} The ledger.
 */
export function createTypedCommands(): TypedCommands {
  let pending: TypedCommand[] = [];
  return {
    typed: (text, commands) => {
      const expandedFrom = expansionTest(text, commands);
      if (expandedFrom !== undefined) pending = [...pending, { text, expandedFrom }];
    },
    original: (text) => {
      const command = pending.find((candidate) => candidate.expandedFrom(text));
      if (command === undefined) return text;
      pending = pending.filter((candidate) => candidate !== command);
      return command.text;
    },
    clear: () => {
      pending = [];
    },
  };
}
