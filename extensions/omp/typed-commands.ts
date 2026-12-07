import { messageText } from "../shared/memory-ingest-turns.ts";

/** The message OMP sends for a `/skill:` command the user typed. */
const SKILL_PROMPT = "skill-prompt";

/** A message's fields that say who wrote it. */
interface Authorship {
  readonly role?: unknown;
  readonly customType?: unknown;
  readonly attribution?: unknown;
  readonly synthetic?: unknown;
  readonly content?: unknown;
  readonly timestamp?: unknown;
}

/** Puts back the slash command the user typed in place of what OMP made of it. */
export interface TypedCommands {
  /** Note an input; a slash command sent to an idle session waits for its message. */
  readonly typed: (text: string, idle: boolean) => void;
  /** The message as written, or nothing for one OMP wrote itself. */
  readonly written: (message: unknown) => unknown;
}

/**
 * Whether OMP wrote a user message itself, like an auto-continue.
 *
 * @param message - A finished message.
 * @returns {boolean} True for a synthetic user message or one OMP credits to the agent.
 */
function isOmpWritten(message: Authorship): boolean {
  return message.role === "user" && (message.synthetic === true || message.attribution === "agent");
}

/**
 * Whether a message is OMP's expansion of a `/skill:` command the user typed.
 *
 * @param message - A finished message.
 * @returns {boolean} True for a skill prompt the user invoked.
 */
function isSkillPrompt(message: Authorship): boolean {
  return (
    message.role === "custom" &&
    message.customType === SKILL_PROMPT &&
    message.attribution === "user"
  );
}

/**
 * A message with the command typed in place of its expansion.
 *
 * @param message - The user message or skill prompt OMP sent.
 * @param command - What the user typed.
 * @returns {unknown} A user message holding the command.
 */
function asCommand(message: Authorship, command: string): unknown {
  if (message.role === "user") {
    return messageText(message.content) === command ? message : { ...message, content: command };
  }
  return { role: "user", content: command, timestamp: message.timestamp };
}

/**
 * Pair a slash command typed into an idle session with the message OMP expanded it into.
 *
 * @returns {TypedCommands} The pairing for one session.
 */
export function createTypedCommands(): TypedCommands {
  let pending: string | undefined;
  return {
    typed(text, idle) {
      pending = idle && text.startsWith("/") ? text : undefined;
    },
    written(message) {
      if (typeof message !== "object" || message === null) return message;
      const fields = message as Authorship;
      if (isOmpWritten(fields)) return undefined;
      if (fields.role !== "user" && !isSkillPrompt(fields)) return message;
      const command = pending;
      pending = undefined;
      return command === undefined ? message : asCommand(fields, command);
    },
  };
}
