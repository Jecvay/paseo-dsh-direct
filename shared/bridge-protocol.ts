import type { SubagentSettingsSave, SubagentSettingsView } from "./subagent-settings.js";
import type {
  ModelImportApplyInput,
  ModelImportApplyResult,
  ModelImportPreview,
} from "./model-import.js";

/** The package-owned JSONL boundary. No DSH or Node runtime imports. */
export const BRIDGE_PROTOCOL_VERSION = 1 as const;
/** Maximum UTF-8 bytes serialized per bridge job output slice and client preview window. */
export const MAX_BRIDGE_JOB_OUTPUT_BYTES = 32 * 1024;
export type JsonObject = Record<string, unknown>;
export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}
export interface DshSessionEvent {
  type: string;
  seq: number;
  time: number;
  data: JsonObject;
  surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number };
  sourceEventSeqs?: number[];
  /** Materialized tool-result images attached by the bridge for replay snapshots. */
  images?: ToolImageOutcome[];
}
export type DshStreamFrame =
  | {
      type: "start";
      attemptId: string;
      revision: number;
      turn: number;
      step: number;
    }
  | {
      type: "chunk";
      attemptId: string;
      revision: number;
      index: number;
      time: number;
      chunk: JsonObject;
    }
  | {
      type: "end";
      attemptId: string;
      revision: number;
      index: number;
      outcome:
        | { kind: "abandoned" }
        | {
            kind: "committed";
            eventType: "assistant/message" | "assistant/attempt";
            seq: number;
          };
    };
/**
 * One image a tool result produced, already written to a file the plugin can
 * hand to Paseo. `index` is the position of the image block in the tool
 * message's content, so the plugin can keep the order the model saw.
 */
export type ToolImageOutcome =
  | { index: number; status: "ready"; path: string; name?: string }
  | { index: number; status: "failed"; code: string; message: string }
  | { index: number; status: "unavailable" };

export interface SessionSummary {
  id: string;
  createdAt: number;
  cwd?: string;
  title?: string;
  parentSession?: string;
  origin?: string;
  agentPreset?: string;
}
export interface SessionSnapshot {
  session: SessionSummary;
  events: DshSessionEvent[];
  inheritedEventCount: number;
}
export interface BridgeCatalog {
  models: Array<{
    id: string;
    provider: string;
    model: string;
    name: string;
    providerName: string;
    reasoningEfforts?: Array<{
      id: string;
      name: string;
      description?: string;
    }>;
    defaultEffort?: string;
  }>;
  presets: Array<{ id: string; name?: string; description?: string }>;
  defaultModel?: ModelSelection;
  defaultModelFallback?: boolean;
  defaultPreset?: string;
  permissionPresets?: Array<{ id: string; name: string; description?: string }>;
  defaultPermissionPreset?: string;
}
export interface BridgeInitializeResult {
  protocolVersion: 1;
  profile: string;
  capabilities: {
    stream: true;
    approvals: boolean;
    questions: boolean;
    history: true;
    cancel: true;
    /** The profile mounts DSH's Agent Teams service and accepts `teamMode`. */
    teamMode?: boolean;
  };
  catalog: BridgeCatalog;
  /**
   * DSH services or methods the bridge requires that this DSH does not provide,
   * as `service` or `service.method`. Absent or empty when nothing is missing;
   * the plugin refuses to connect otherwise.
   */
  missing?: string[];
}
export interface SessionOpenParams {
  sessionId?: string;
  resume?: boolean;
  cwd: string;
  model?: ModelSelection;
  preset?: string;
  permissionPreset?: string;
  /** Agent Teams selection to apply on open; omitted keeps the profile default for a new session or the persisted selection on resume. */
  teamMode?: boolean;
  /** Appended to the DSH system prompt for this agent only. */
  systemPrompt?: string;
  /** Exact grants to compare with the originating MCP registration at execution time. */
  preapprovedTools?: McpToolIdentity[];
}
export interface SubagentSessionSnapshot {
  sessionId: string;
  parentSessionId: string;
  cwd: string;
  agentPreset?: string;
  label?: string;
  provider?: string;
  events: DshSessionEvent[];
}
export interface SessionOpenResult {
  sessionId: string;
  cwd: string;
  model?: ModelSelection;
  preset?: string;
  permissionPreset?: string;
  /** Current Agent Teams selection when the profile supports it. */
  teamMode?: boolean;
  /**
   * Whole-session figures already accumulated by DSH. Absent when the profile
   * mounts no projection registry, the snapshot fails, or no figure has been
   * measured yet; the provider then learns the baseline from the first reading.
   */
  usage?: BridgeUsage;
  events: DshSessionEvent[];
  subagents?: SubagentSessionSnapshot[];
}
export interface QuestionItem {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  intent?: { kind: "plan-review"; approve: string };
}
export interface QuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}
export interface McpToolIdentity { server: string; tool: string }
export interface InteractionRequest {
  sessionId: string;
  requestId: string;
  kind: "approval" | "questions";
  callId?: string;
  toolName?: string;
  mcp?: McpToolIdentity;
  reason?: string;
  questions?: QuestionItem[];
}
/** Prompt content; the bridge stores images and files in DSH's attachment store. */
export type PromptPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string; name?: string }
  | { type: "file"; path: string; name?: string };
/** The line DSH parses as a slash command or a skill invocation. */
export function slashLine(name: string, args: string): string {
  return args ? `/${name} ${args}` : `/${name}`;
}
/** One slash entry: a DSH registered command or a user-invocable skill. */
export interface SlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind: "command" | "skill";
}
export interface CommandResult {
  kind: "success" | "error";
  text?: string;
  /** Whether the command left the agent running a model turn. */
  running: boolean;
}
export type BridgeJobStatus =
  | "running"
  | "stopping"
  | "completed"
  | "killed"
  | "failed";
export type BridgeJobOwnerKind = "root" | "subagent" | "shared";
export interface BridgeJobSummary {
  id: string;
  kind: string;
  label: string;
  status: BridgeJobStatus;
  ownerKind: BridgeJobOwnerKind;
  ownerSessionId?: string;
  ownerLabel?: string;
  progress?: string;
  detail?: string;
  startedAt: number;
  finishedAt?: number;
  outputTotalBytes: number;
  outputEarliestBytes: number;
  canReadOutput: boolean;
  canStop: boolean;
}
export interface BridgeJobOutputChunk {
  at: number;
  text: string;
  channel?: "stdout" | "stderr" | "log";
  gapBefore?: true;
}
export interface BridgeJobOutputSlice {
  job: BridgeJobSummary | null;
  chunks: BridgeJobOutputChunk[];
  nextByte: number;
  lossy: boolean;
}
export interface BridgeMethods {
  "bridge.initialize": { params: {}; result: BridgeInitializeResult };
  "subagent.settings.read": { params: {}; result: SubagentSettingsView };
  "subagent.settings.save": { params: SubagentSettingsSave; result: SubagentSettingsView };
  "model-import.preview": { params: {}; result: ModelImportPreview };
  "model-import.apply": { params: ModelImportApplyInput; result: ModelImportApplyResult };
  "session.list": {
    params: { cwd?: string; query?: string; limit?: number };
    result: { sessions: SessionSummary[] };
  };
  "session.read": { params: { sessionId: string }; result: SessionSnapshot };
  "session.open": { params: SessionOpenParams; result: SessionOpenResult };
  "session.prompt": {
    params: { sessionId: string; content: PromptPart[] };
    result: { messageId: string };
  };
  "session.steer": {
    /** `clientMessageId` lets the bridge tag the matching native `user/message` with the host's `clientMessageId`. */
    params: { sessionId: string; content: PromptPart[]; clientMessageId?: string };
    result: { messageId: string };
  };
  "session.configure": {
    params: {
      sessionId: string;
      model?: ModelSelection;
      preset?: string;
      permissionPreset?: string;
      teamMode?: boolean;
    };
    result: {
      model?: ModelSelection;
      preset?: string;
      permissionPreset?: string;
      teamMode?: boolean;
    };
  };
  "session.commands": {
    params: { sessionId: string };
    result: { commands: SlashCommand[] };
  };
  "session.command": {
    params: { sessionId: string; name: string; arguments: string };
    result: CommandResult;
  };
  "session.rename": {
    params: { sessionId: string; title: string };
    result: {};
  };
  "session.cancel": { params: { sessionId: string }; result: {} };
  "session.can_stop_runtime": {
    params: { sessionId: string };
    result: { canStop: boolean };
  };
  "session.jobs.list": {
    params: { sessionId: string };
    result: { supported: boolean; jobs: BridgeJobSummary[] };
  };
  "session.jobs.output": {
    params: { sessionId: string; jobId: string; fromByte?: number };
    result: BridgeJobOutputSlice;
  };
  "session.jobs.kill": {
    params: { sessionId: string; jobId: string };
    result: { outcome: "requested" | "already-finished" | "not-found" };
  };
  "session.close": { params: { sessionId: string }; result: {} };
  "interaction.respond": {
    params: {
      requestId: string;
      outcome?: "allowed-once" | "rejected";
      answers?: QuestionAnswer[];
    };
    result: {};
  };
  "bridge.shutdown": { params: {}; result: {} };
}
/**
 * One session's token and context figures.
 *
 * Every field except `cacheWriteTokens` matches Paseo's `ProviderUsage` by name.
 * `cacheWriteTokens` comes from DSH's token projection, feeds the plugin's
 * cache-hit metric, and is stripped by the provider's Paseo-facing mapping.
 */
export interface BridgeUsage {
  /** A DSH projection stopped. Replace cached readings with the still-healthy units. */
  replacePrevious?: true;
  /** Uncached prompt tokens reported by the provider. */
  inputTokens?: number;
  /** Prompt tokens served from the provider's cache. */
  cachedInputTokens?: number;
  /**
   * Prompt tokens written to the provider's cache. Paseo has no matching usage
   * field; the plugin keeps it for cache-hit metrics only.
   */
  cacheWriteTokens?: number;
  /** Completion tokens produced by the model. */
  outputTokens?: number;
  /** Provider-reported prompt size of the newest request. */
  contextWindowUsedTokens?: number;
  /** Route context capacity paired with that pressure. */
  contextWindowMaxTokens?: number;
}
export interface BridgeNotifications {
  "bridge.ready": { protocolVersion: 1 };
  /**
   * `images` carries the tool-result images the bridge already materialized on
   * disk. It is present on every event so the plugin never has to infer whether
   * a given event type can carry images.
   */
  "session.event": {
    sessionId: string;
    event: DshSessionEvent;
    images: ToolImageOutcome[];
    /**
     * Present on the `user/message` a steer committed: the host `clientMessageId`
     * originally sent on `session.steer`, so the provider can correlate the native
     * DSH event with the host's submitted prompt. Ephemeral bridge metadata; never
     * written into the DSH session.
     */
    clientMessageId?: string;
  };
  "session.mcp_tool": { sessionId: string; callId: string; name: string; mcp: McpToolIdentity };
  "session.stream": { sessionId: string; frame: DshStreamFrame };
  "session.status": { sessionId: string; status: "idle" | "running" };
  "session.usage": { sessionId: string; usage: BridgeUsage };
  "session.jobs": { sessionId: string; jobs: BridgeJobSummary[] };
  "session.child": {
    sessionId: string;
    parentSessionId: string;
    cwd: string;
    agentPreset?: string;
    label?: string;
    provider?: string;
  };
  "interaction.request": InteractionRequest;
  "interaction.closed": { requestId: string; sessionId: string };
}
export interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: keyof BridgeMethods;
  params?: JsonObject;
}
export type RpcResponse =
  | { jsonrpc: "2.0"; id: string | number; result: unknown }
  | {
      jsonrpc: "2.0";
      id: string | number | null;
      error: { code: number; message: string };
    };
export type RpcNotification = {
  [K in keyof BridgeNotifications]: {
    jsonrpc: "2.0";
    method: K;
    params: BridgeNotifications[K];
  };
}[keyof BridgeNotifications];
