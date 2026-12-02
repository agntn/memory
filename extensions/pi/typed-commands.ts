import { readFileSync } from "node:fs";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";

/** Pi's argument placeholders: `$1`, `$@`, `$ARGUMENTS`, `${1:-x}`, `${@:2}`. */
const PLACEHOLDER = /\$\{(?:\d+|ARGUMENTS|@):-[^}]*\}|\$\{@:\d+(?::\d+)?\}|\$(?:ARGUMENTS|@|\d+)/gu;

/** How well an expansion fits a typed command: not at all, by shape, or with its arguments. */
type Fit = 0 | 1 | 2;

/** A slash command from `pi.getCommands()`, only the fields read here. */
interface CommandInfo {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo?: Readonly<{ path?: string }>;
}

/** A command the user typed, waiting for the message Pi expands it into. */
interface TypedCommand {
  readonly text: string;
  readonly fit: (text: string) => Fit;
}

/** A template body cut at its placeholders. */
interface TemplateShape {
  readonly first: string;
  readonly middle: readonly string[];
  readonly last: string;
}

/**
 * What each placeholder took, when `text` has the template's literals in order.
 *
 * @param text - The expanded message.
 * @param shape - The template's literals.
 * @returns {string[] | undefined} The filled holes, or nothing when the literals don't fit.
 */
function templateHoles(text: string, shape: TemplateShape): string[] | undefined {
  const end = text.length - shape.last.length;
  if (!text.startsWith(shape.first) || !text.endsWith(shape.last) || end < shape.first.length) {
    return undefined;
  }
  const holes: string[] = [];
  let at = shape.first.length;
  for (const literal of shape.middle) {
    const found = text.indexOf(literal, at);
    if (found === -1 || found + literal.length > end) return undefined;
    holes.push(text.slice(at, found));
    at = found + literal.length;
  }
  return [...holes, text.slice(at, end)];
}

/**
 * Recognizes the message a prompt template expands into, from the template file.
 *
 * @param path - The template's file.
 * @param args - The arguments typed after the command.
 * @returns {((text: string) => Fit) | undefined} The test, or nothing for a bare template.
 */
function templateFit(path: string, args: string): ((text: string) => Fit) | undefined {
  let literals: string[];
  try {
    literals = stripFrontmatter(readFileSync(path, "utf8")).trim().split(PLACEHOLDER);
  } catch {
    return undefined;
  }
  if (literals.every((literal) => literal.trim() === "")) return undefined;
  if (literals.length === 1) return (text) => (text.trim() === literals[0] ? 2 : 0);
  const shape = { first: literals[0]!, middle: literals.slice(1, -1), last: literals.at(-1)! };
  return (text) => {
    const holes = templateHoles(text.trim(), shape);
    if (holes === undefined) return 0;
    return holes.every((hole) => args.includes(hole)) ? 2 : 1;
  };
}

/**
 * Recognizes the block Pi wraps a skill in, with the arguments after it.
 *
 * @param name - The skill's name.
 * @param args - The arguments typed after the command.
 * @returns {(text: string) => Fit} The test.
 */
function skillFit(name: string, args: string): (text: string) => Fit {
  const opening = `<skill name="${name}" location="`;
  const ending = args === "" ? "\n</skill>" : `\n</skill>\n\n${args}`;
  return (text) => {
    if (!text.startsWith(opening)) return 0;
    return text.endsWith(ending) ? 2 : 1;
  };
}

/**
 * The arguments typed after a slash command.
 *
 * @param text - The raw input.
 * @returns {string} Everything after the first space, trimmed.
 */
function commandArgs(text: string): string {
  const space = text.indexOf(" ");
  return space === -1 ? "" : text.slice(space + 1).trim();
}

/**
 * How to recognize what Pi makes of a typed slash command.
 *
 * @param text - The raw input.
 * @param commands - Pi's slash commands.
 * @returns {((text: string) => Fit) | undefined} The test, or nothing for other commands.
 */
function expansionFit(
  text: string,
  commands: readonly CommandInfo[],
): ((text: string) => Fit) | undefined {
  const name = /^\/(\S+)/u.exec(text)?.[1];
  const command = commands.find((candidate) => candidate.name === name);
  const args = commandArgs(text);
  if (command?.source === "skill") return skillFit(command.name.slice("skill:".length), args);
  const path = command?.sourceInfo?.path;
  return command?.source === "prompt" && path !== undefined ? templateFit(path, args) : undefined;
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
      const fit = expansionFit(text, commands);
      if (fit !== undefined) pending = [...pending, { text, fit }];
    },
    original: (text) => {
      const command =
        pending.find((candidate) => candidate.fit(text) === 2) ??
        pending.find((candidate) => candidate.fit(text) === 1);
      if (command === undefined) return text;
      pending = pending.filter((candidate) => candidate !== command);
      return command.text;
    },
    clear: () => {
      pending = [];
    },
  };
}
