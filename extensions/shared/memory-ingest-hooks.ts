import {
  createIngestRouter,
  type IngestRouterOptions,
  type RouteHost,
  unmappedChannelNotice,
} from "./memory-ingest-routes.ts";
import { createTurnIngest, type TurnContext } from "./memory-ingest-turns.ts";
import { createMissingNamespaces } from "./memory-missing-namespaces.ts";
import { projectMemoryScope } from "./memory-project-scope.ts";
import { configuredRedactionShapes, loadRedactor, type Redactor } from "./redaction.ts";

/** A finished tool call, as far as ingest cares. */
export interface FinishedToolCall {
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
}

/** What a harness's events hand the background ingest. */
export interface IngestHooks {
  /** Look the project's namespace up early, so the first run rarely waits. */
  readonly sessionStart: (cwd: string) => void;
  /** What the agent hears at the start of a run, if anything. */
  readonly runNotice: (host: RouteHost) => Promise<string | undefined>;
  /** Route to a namespace again once the agent created it. */
  readonly toolResult: (call: FinishedToolCall) => void;
  /** Queue one finished message. */
  readonly message: (message: unknown, host: RouteHost) => Promise<void>;
  /** Count a finished turn. */
  readonly turn: (context: TurnContext) => void;
  /** Send what's left as the session ends. */
  readonly shutdown: (context: TurnContext) => Promise<void>;
}

/** Where the conversation goes, how often, and which file the notices point at. */
export interface IngestHookOptions {
  readonly routes: IngestRouterOptions;
  readonly every: number;
  readonly configPath: string;
}

/**
 * Batch a session's conversation into memory, each message routed to its profile.
 *
 * @param options - Routes, interval and the harness's settings file.
 * @returns {IngestHooks} What the harness's events call.
 */
export function createIngestHooks(options: IngestHookOptions): IngestHooks {
  const { routes, every, configPath } = options;
  const shapes = configuredRedactionShapes();
  let redactor: Redactor | undefined;
  const router = createIngestRouter({ ...routes, redact: (text) => redactor!(text).text });
  const namespaces = createMissingNamespaces({ configPath, key: router.projectKey });
  const ingest = createTurnIngest(every, { onMissing: namespaces.report });
  let started = false;

  /**
   * What only the first run has to say, after a short wait for the project's namespace lookup.
   *
   * @param host - The host at the run's start.
   * @returns {Promise<string[]>} The unmapped channel's note on the first run, else nothing.
   */
  async function firstRunNotices(host: RouteHost): Promise<string[]> {
    if (started) return [];
    started = true;
    const project = router.project(host);
    if (project !== undefined) await namespaces.watch(project);
    const channel = router.unmappedChannel(host);
    return channel === undefined ? [] : [unmappedChannelNotice(channel, configPath)];
  }

  return {
    sessionStart(cwd) {
      const project = projectMemoryScope(cwd, routes.projects);
      if (project !== undefined) namespaces.check(project.namespace);
    },
    async runNotice(host) {
      const notices = [...(await firstRunNotices(host)), ...namespaces.notices()];
      return notices.length === 0 ? undefined : notices.join("\n\n");
    },
    toolResult({ toolName, input, isError }) {
      const { namespace } = input;
      if (toolName !== "memory_namespace_create" || isError || typeof namespace !== "string")
        return;
      namespaces.forget(namespace);
      ingest.created(namespace);
    },
    async message(message, host) {
      redactor ??= await loadRedactor(shapes);
      ingest.add(router.route(message, host));
    },
    turn(context) {
      ingest.turn(context);
    },
    shutdown: (context) => ingest.flush(context),
  };
}
