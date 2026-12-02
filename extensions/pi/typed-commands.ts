import { readFileSync } from "node:fs";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";

/** Pi's argument placeholders, as its `substituteArgs` reads them. */
const PLACEHOLDER =
  /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/gu;

/** Typed commands kept at once; one that never expands falls out after this many more. */
const MAX_PENDING = 16;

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
 * The value of `${N:-x}` or `${@:-x}`.
 *
 * @param args - The parsed arguments.
 * @param target - `@`, `ARGUMENTS` or a position.
 * @param fallback - The default.
 * @returns {string} The argument, or the default when it's empty.
 */
function defaulted(args: readonly string[], target: string, fallback: string): string {
  const value =
    target === "@" || target === "ARGUMENTS" ? args.join(" ") : args[Number(target) - 1];
  return value === undefined || value === "" ? fallback : value;
}

/**
 * The value of `${@:N}` or `${@:N:L}`.
 *
 * @param args - The parsed arguments.
 * @param from - The first position.
 * @param length - How many, or all the rest.
 * @returns {string} The arguments joined by spaces.
 */
function sliced(args: readonly string[], from: string, length: string | undefined): string {
  const start = Math.max(Number(from) - 1, 0);
  return args.slice(start, length === undefined ? undefined : start + Number(length)).join(" ");
}

/**
 * Pi's placeholder substitution, which it doesn't export.
 *
 * @param body - The template body.
 * @param args - The parsed arguments.
 * @returns {string} The expanded text.
 */
function substituted(body: string, args: readonly string[]): string {
  return body.replaceAll(PLACEHOLDER, (...match: readonly (string | undefined)[]) => {
    const [, target, fallback = "", from, length, simple = ""] = match;
    if (target !== undefined) return defaulted(args, target, fallback);
    if (from !== undefined) return sliced(args, from, length);
    return simple === "@" || simple === "ARGUMENTS"
      ? args.join(" ")
      : (args[Number(simple) - 1] ?? "");
  });
}

/**
 * Ways Pi may split the typed arguments: by whitespace, or keeping quoted words together.
 *
 * @param args - The text after the command.
 * @returns {string[][]} Each candidate split.
 */
function argumentSplits(args: string): string[][] {
  const words = args.split(/\s+/u).filter((word) => word !== "");
  const quoted = (args.match(/"[^"]*"|'[^']*'|\S+/gu) ?? []).map((token) =>
    /^(["']).*\1$/u.test(token) ? token.slice(1, -1) : token,
  );
  return [words, quoted];
}

/**
 * Recognizes the message a prompt template expands into with these arguments.
 *
 * @param path - The template's file.
 * @param args - The text after the command.
 * @returns {((text: string) => boolean) | undefined} The test, or nothing when the file won't read.
 */
function templateTest(path: string, args: string): ((text: string) => boolean) | undefined {
  let body: string;
  try {
    body = stripFrontmatter(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  const expansions = new Set(argumentSplits(args).map((split) => substituted(body, split)));
  return (text) => expansions.has(text);
}

/**
 * Recognizes the block Pi wraps a skill in, with the arguments after it.
 *
 * @param name - The skill's name.
 * @param args - The text after the command.
 * @returns {(text: string) => boolean} The test.
 */
function skillTest(name: string, args: string): (text: string) => boolean {
  const opening = `<skill name="${name}" location="`;
  const ending = args === "" ? "\n</skill>" : `\n</skill>\n\n${args}`;
  return (text) => text.startsWith(opening) && text.endsWith(ending);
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
  const [, name, args = ""] = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(text) ?? [];
  const command = commands.find((candidate) => candidate.name === name);
  if (command?.source === "skill") {
    return skillTest(command.name.slice("skill:".length), args.trim());
  }
  const path = command?.source === "prompt" ? command.sourceInfo?.path : undefined;
  return path === undefined ? undefined : templateTest(path, args);
}

/** Swaps an expanded prompt template or skill back to the command the user typed. */
export interface TypedCommands {
  /** Note a raw input before Pi expands it. */
  readonly typed: (text: string, commands: readonly CommandInfo[]) => void;
  /** The command behind a user message, or the message's own text when none fits. */
  readonly original: (text: string) => string;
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
      if (expandedFrom !== undefined) {
        pending = [...pending, { text, expandedFrom }].slice(-MAX_PENDING);
      }
    },
    original: (text) => {
      const command = pending.find((candidate) => candidate.expandedFrom(text));
      if (command === undefined) return text;
      pending = pending.filter((candidate) => candidate !== command);
      return command.text;
    },
  };
}
