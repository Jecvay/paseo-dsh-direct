import { defineRpc, type PluginSubscriptionContract } from "@getpaseo/plugin";
import { z } from "zod";
import { MAX_BRIDGE_JOB_OUTPUT_BYTES } from "./bridge-protocol.js";

const SUBSCRIPTION_NAME = /^[a-z][a-z0-9._-]*$/;

/**
 * Lucide icon name for the composer pill (`lucide-react-native` PascalCase export).
 * Paseo rejects the entire client contribution if the icon export name is invalid.
 */
export const JOBS_PILL_ICON = "Terminal";

/** Maximum retained UTF-8 preview window pushed to the client popover per expanded job. */
export const MAX_JOB_OUTPUT_PREVIEW_BYTES = MAX_BRIDGE_JOB_OUTPUT_BYTES;

/**
 * Construct a `PluginSubscriptionContract` without calling `@getpaseo/plugin`'s
 * runtime `defineSubscription` at module load time, so Paseo 0.11–0.15 hosts
 * (which do not export `defineSubscription`) can still load the plugin and
 * degrade gracefully.
 */
function defineCompatibleSubscription<
  InputSchema extends z.ZodType,
  EventSchema extends z.ZodType,
>(definition: {
  name: string;
  input: InputSchema;
  event: EventSchema;
}): PluginSubscriptionContract<InputSchema, EventSchema> {
  const name = definition.name.trim();
  if (!SUBSCRIPTION_NAME.test(name)) {
    throw new Error(`Invalid plugin subscription: ${definition.name}`);
  }
  return {
    name,
    input: definition.input,
    event: definition.event,
  };
}

export const backgroundJobStatusSchema = z.enum([
  "running",
  "stopping",
  "completed",
  "killed",
  "failed",
]);

export type BackgroundJobStatus = z.infer<typeof backgroundJobStatusSchema>;

export const backgroundJobOwnerKindSchema = z.enum([
  "root",
  "subagent",
  "shared",
]);

export type BackgroundJobOwnerKind = z.infer<typeof backgroundJobOwnerKindSchema>;

export function isBackgroundJobActive(status: BackgroundJobStatus): boolean {
  return status === "running" || status === "stopping";
}

export const backgroundJobItemSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  label: z.string(),
  status: backgroundJobStatusSchema,
  ownerKind: backgroundJobOwnerKindSchema,
  ownerSessionId: z.string().min(1).optional(),
  ownerLabel: z.string().min(1).optional(),
  progress: z.string().optional(),
  detail: z.string().optional(),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  outputTotalBytes: z.number().int().nonnegative(),
  outputEarliestBytes: z.number().int().nonnegative(),
  canReadOutput: z.boolean(),
  canStop: z.boolean(),
});

export type BackgroundJobItem = z.infer<typeof backgroundJobItemSchema>;

export const agentJobsSummarySchema = z.object({
  agentId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  runtimeId: z.string().min(1),
  activeCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
});

export type AgentJobsSummary = z.infer<typeof agentJobsSummarySchema>;

export const agentJobsSummariesEventSchema = z.object({
  summaries: z.array(agentJobsSummarySchema),
});

export type AgentJobsSummariesEvent = z.infer<typeof agentJobsSummariesEventSchema>;

export const agentJobsRosterEventSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("inactive"),
  }),
  z.object({
    state: z.literal("ready"),
    runtimeId: z.string().min(1),
    supported: z.boolean(),
    jobs: z.array(backgroundJobItemSchema),
  }),
]);

export type AgentJobsRosterEvent = z.infer<typeof agentJobsRosterEventSchema>;

export const agentJobOutputEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    text: z.string(),
    truncatedHead: z.boolean(),
    totalBytes: z.number().int().nonnegative(),
    status: backgroundJobStatusSchema.optional(),
    missing: z.boolean(),
  }),
]);

export type AgentJobOutputEvent = z.infer<typeof agentJobOutputEventSchema>;

export const stopAgentJobResultSchema = z.object({
  outcome: z.enum(["requested", "already-finished", "not-found", "stale-session"]),
});

export type StopAgentJobResult = z.infer<typeof stopAgentJobResultSchema>;

/** Global lightweight count feed used to register and update per-agent composer pills. */
export const watchAgentJobsSummaries = defineCompatibleSubscription({
  name: "dsh.jobs.summaries",
  input: z.object({}),
  event: agentJobsSummariesEventSchema,
});

/** Per-agent job roster streamed while the popover or bottom sheet is open. */
export const watchAgentJobs = defineCompatibleSubscription({
  name: "dsh.jobs.agent",
  input: z.object({
    agentId: z.string().min(1),
  }),
  event: agentJobsRosterEventSchema,
});

/** Demand-driven non-consuming output preview streamed while one job row is expanded. */
export const watchAgentJobOutput = defineCompatibleSubscription({
  name: "dsh.jobs.output",
  input: z.object({
    agentId: z.string().min(1),
    runtimeId: z.string().min(1),
    jobId: z.string().min(1),
  }),
  event: agentJobOutputEventSchema,
});

/** Stop one live background job fenced to its active Paseo runtime generation. */
export const stopAgentJob = defineRpc({
  name: "dsh.jobs.stop",
  input: z.object({
    agentId: z.string().min(1),
    runtimeId: z.string().min(1),
    jobId: z.string().min(1),
  }),
  output: stopAgentJobResultSchema,
});
