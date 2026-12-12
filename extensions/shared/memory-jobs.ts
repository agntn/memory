import { defineTool, Type, type ToolDefinition, type ToolResult } from "@agntn/tools";
import { hostSessionId } from "./memory-tool-definitions.ts";

const operations = {
  memory_remember: true,
  memory_supersede: true,
  memory_supersession_resume: true,
  memory_recall_wait: true,
};

interface Job {
  readonly session: string;
  outcome?: { result: ToolResult } | { error: unknown };
}

/**
 * A job id isn't a receipt for a write.
 *
 * @param jobId - Key for the status call.
 * @returns {ToolResult} The pending notice.
 */
function pending(jobId: string): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: `Pending. Check memory_job_status with jobId ${jobId} in this session before relying on the result. Don't repeat the call.`,
      },
    ],
    details: { jobId, status: "pending" },
  };
}

/**
 * Keep jobs local to one extension instance.
 *
 * @param tools - Shared memory tools.
 * @param harness - Host that owns the session.
 * @returns {readonly ToolDefinition[]} Tools with background calls and status.
 */
export function withMemoryJobs(
  tools: readonly ToolDefinition[],
  harness: "pi" | "omp",
): readonly ToolDefinition[] {
  const jobs = new Map<string, Job>();

  function sessionOf(host: unknown): string {
    const session = hostSessionId(harness, host);
    if (!session) throw new Error("Background calls need a session. Omit background to wait here.");
    return session;
  }

  function backgroundTool(tool: ToolDefinition): ToolDefinition {
    if (!Object.hasOwn(operations, tool.name)) return tool;
    return defineTool({
      ...tool,
      input: Type.Object(
        {
          ...tool.input.properties,
          background: Type.Optional(
            Type.Boolean({
              description:
                "Return a job id instead of waiting. Check memory_job_status in this session before exit. Defaults to false.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      execute({ background, ...input }, context) {
        if (!background) return tool.execute(input, context);
        context.signal?.throwIfAborted();
        const job: Job = { session: sessionOf(context.host) };
        if (jobs.size >= 64) throw new Error("Too many memory jobs. Omit background to wait here.");
        const jobId = crypto.randomUUID();
        const work = tool.execute(input, { host: context.host, signal: context.signal });
        jobs.set(jobId, job);
        void Promise.resolve(work)
          .then(
            (result) => {
              job.outcome = { result };
            },
            (error: unknown) => {
              job.outcome = { error };
            },
          )
          .finally(() => setTimeout(() => jobs.delete(jobId), 15 * 60_000).unref());
        return pending(jobId);
      },
    });
  }

  const status = defineTool({
    name: "memory_job_status",
    title: "Memory job",
    description:
      "Check a background memory call without waiting. Returns pending, the original result or the original error. Results stay in this session for 15 minutes after completion or until the extension exits.",
    snippet: "Check a background memory call by job id.",
    effect: "read",
    openWorld: false,
    input: Type.Object(
      { jobId: Type.String({ minLength: 1, description: "The jobId from the pending call." }) },
      { additionalProperties: false },
    ),
    execute({ jobId }, context) {
      const job = jobs.get(jobId);
      if (!job || job.session !== sessionOf(context.host)) {
        throw new Error("No such job in this session. Check what was stored before retrying.");
      }
      if (!job.outcome) return pending(jobId);
      if ("error" in job.outcome) throw job.outcome.error;
      return job.outcome.result;
    },
  });
  return [...tools.map(backgroundTool), status];
}
