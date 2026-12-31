import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type {
  BridgeCatalog,
  BridgeInitializeResult,
  BridgeJobOutputChunk,
  BridgeJobOutputSlice,
  BridgeJobStatus,
  BridgeJobSummary,
  BridgeMethods,
  BridgeNotifications,
  BridgeUsage,
  DshSessionEvent,
  InteractionRequest,
  JsonObject,
  ModelSelection,
  McpToolIdentity,
  QuestionAnswer,
  QuestionItem,
  SessionOpenParams,
  SessionOpenResult,
  SessionSummary,
  SubagentSessionSnapshot,
  PromptPart,
  SlashCommand,
} from "../../shared/bridge-protocol.js";
import { isPrunedToolResult } from "../tool-result.js";
import { SubagentSettings } from "./subagent-settings.js";
import { ModelImport } from "./model-import.js";
import { canStopSessionRuntime, SubagentRunTracker } from "./runtime-safety.js";
import { MAX_BRIDGE_JOB_OUTPUT_BYTES, slashLine } from "../../shared/bridge-protocol.js";
import type { ToolImageOutcome } from "../../shared/bridge-protocol.js";
import { DEFAULT_PROFILE } from "../../shared/profile.js";
import { materializeToolImages } from "./tool-images.js";
import type {
  ApprovalOutcome,
  HostAgent,
  HostContext,
  HostHandle,
  HostHelpers,
  McpServerHandles,
  HostJobView,
  HostServices,
  HostSession,
} from "./host.js";

/** Queue complete params immediately, resolving deferred payloads before writing. */
type Notify = <K extends keyof BridgeNotifications>(
  method: K,
  params: BridgeNotifications[K] | Promise<BridgeNotifications[K]>,
) => void;
interface PendingInteraction {
  request: InteractionRequest;
  finish(value?: ApprovalOutcome | { answers: QuestionAnswer[] }): void;
}
interface RecordEntry {
  handle: HostHandle;
  preset?: string;
  /**
   * Root-session steer inputs awaiting their committed `user/message`, keyed by
   * the message UUID the bridge mints, which DSH echoes as the committed
   * `user/message` id. The value is the host client ID to
   * tag that one native event with. Entries are removed when the matching event
   * is emitted, when DSH discards the queued message, or when the session closes,
   * so a steer that never commits cannot alias a later message.
   */
  steerCorrelations: Map<string, string>;
}

/** The handle owns the live definition; only a losslessly encoded public name reveals its raw tool. */
function registeredMcpTool(servers: McpServerHandles, definition: object, name: string): McpToolIdentity | undefined {
  if (!name.startsWith("mcp__") || name.length > 64 || /_[0-9a-f]{12}$/u.test(name)) return undefined;
  for (const [server, handle] of servers) {
    const prefix = `mcp__${server}__`;
    if (!name.startsWith(prefix) || !handle.registers(definition)) continue;
    const tool = name.slice(prefix.length);
    if (/^[A-Za-z0-9_-]+$/u.test(tool)) return { server, tool };
  }
  return undefined;
}

function nonempty(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${field} must be a nonempty string`);
  return value;
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function selection(input: unknown): ModelSelection | undefined {
  const value = record(input);
  if (
    typeof value.provider !== "string" ||
    !value.provider ||
    typeof value.model !== "string" ||
    !value.model
  )
    return;
  return {
    provider: value.provider,
    model: value.model,
    ...(typeof value.reasoningEffort === "string"
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
  };
}

/**
 * Choose the default model Paseo should offer from the models DSH actually
 * advertises. The configured default is only kept when DSH still lists it;
 * otherwise prefer another model from the same provider, then the first
 * advertised model. A configured reasoning effort only belongs to the exact
 * configured model, never to a fallback.
 */
function resolveDefaultModel(
  models: BridgeCatalog["models"],
  configured: ModelSelection | undefined,
): ModelSelection | undefined {
  if (
    configured &&
    models.some(
      (model) =>
        model.provider === configured.provider &&
        model.model === configured.model,
    )
  ) {
    return configured;
  }
  const fallback =
    (configured &&
      models.find((model) => model.provider === configured.provider)) ??
    models[0];
  return fallback
    ? { provider: fallback.provider, model: fallback.model }
    : undefined;
}
/** Host services and methods every bridge method relies on; `service` alone means the service itself. */
const REQUIRED_HOST_SURFACE = {
  agents: ["get", "create", "resume"],
  sessionQuery: ["listSessions", "readSession", "observeSession"],
  agentPresets: ["list", "resolve", "mount", "select"],
  llm: ["listProviders", "listModels"],
} as const;

/** The required host services and methods this DSH does not provide. */
export function missingHostSurface(ctx: HostContext): string[] {
  const missing: string[] = [];
  for (const [service, methods] of Object.entries(REQUIRED_HOST_SURFACE)) {
    let provided: unknown;
    try {
      provided = ctx.get(service as keyof HostServices);
    } catch {
      // A service that is not registered may throw instead of returning undefined.
      provided = undefined;
    }
    if (provided === null || typeof provided !== "object") {
      missing.push(service);
      continue;
    }
    for (const method of methods) {
      if (typeof (provided as Record<string, unknown>)[method] !== "function") {
        missing.push(`${service}.${method}`);
      }
    }
  }
  return missing;
}

const JOBS_FLUSH_MS = 100;
const MAX_RETAINED_SETTLED_JOBS = 20;
const BRIDGE_JOB_STATUSES = new Set<BridgeJobStatus>([
  "running",
  "stopping",
  "completed",
  "killed",
  "failed",
]);

export class BridgeService {
  private readonly owned = new Map<string, RecordEntry>();
  private readonly opening = new Map<string, Promise<SessionOpenResult>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly roots = new Set<string>();
  private readonly tracked = new Set<string>();
  private readonly childrenByRoot = new Map<string, Set<string>>();
  private readonly childLabels = new Map<string, { label?: string; agentPreset?: string }>();
  private readonly inheritedEventCount = new Map<string, number>();
  private readonly parent = new Map<string, string>();
  private readonly commandAborts = new Map<string, AbortController>();
  private readonly preapproved = new Map<string, readonly McpToolIdentity[]>();
  private readonly interactions = new Map<string, PendingInteraction>();
  private readonly subscriptions: Array<() => void> = [];
  /** Last usage payload sent per session, so an unchanged fold is not re-sent. */
  private readonly lastUsage = new Map<string, string>();
  /** Last background-jobs payload sent per root session, so unchanged rosters stay quiet. */
  private readonly lastJobsPayload = new Map<string, string>();
  /** Live jobs by id from the process-wide event stream, including detached or unowned owners. */
  private readonly activeJobIds = new Map<string, string | undefined>();
  private readonly jobsFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Folded titles per session id, so repeated import listings stay cheap. */
  private readonly titles = new Map<string, string>();
  private stopping = false;
  private stopTask?: Promise<{}>;
  /** Set once catalog() finishes, so an empty catalog is distinct from "not built yet". */
  private catalogDefault?: { model?: ModelSelection };
  private readonly subagentSettings: SubagentSettings;
  private subagentSettingsInitializationError?: Error;
  private readonly modelImport: ModelImport;
  private readonly lightweight: boolean;
  private readonly skipSubagentInitialization: boolean;
  private readonly subagentRuns = new SubagentRunTracker();

  constructor(
    private readonly ctx: HostContext,
    private readonly notify: Notify,
    private readonly imagesDir: string,
    private readonly profile = DEFAULT_PROFILE,
    private readonly helpers?: HostHelpers,
    mcpServers?: McpServerHandles,
    options: { parseEntryYaml?: (text: string) => unknown; lightweight?: boolean; skipSubagentInitialization?: boolean } = {},
  ) {
    this.subagentSettings = new SubagentSettings(ctx, profile);
    this.modelImport = new ModelImport(ctx, profile, { parseEntryYaml: options.parseEntryYaml });
    this.lightweight = options.lightweight === true;
    this.skipSubagentInitialization = options.skipSubagentInitialization === true;
    this.subscriptions.push(
      ctx.on("session/created", (session) => {
        if (session.header.parentSession && session.header.origin !== "side") {
          const sessionId = String(session.id);
          const parentSessionId = String(session.header.parentSession);
          this.parent.set(sessionId, parentSessionId);
          const rootId = this.rootForId(parentSessionId);
          if (rootId) {
            const alreadyTracked = this.tracked.has(sessionId);
            this.trackChildSession(
              rootId,
              sessionId,
              parentSessionId,
              session.inheritedEventCount,
            );
            if (!alreadyTracked) {
              const ownEvents = session
                .snapshotEvents()
                .slice(session.inheritedEventCount ?? 0);
              const meta = subagentEventMeta(
                ownEvents,
                session.header.agentPreset,
              );
              this.updateChildLabel(sessionId, {
                ...(meta.label ? { label: meta.label } : {}),
                ...(meta.agentPreset ? { agentPreset: meta.agentPreset } : {}),
              });
              notify("session.child", {
                sessionId,
                parentSessionId,
                cwd: session.header.cwd ?? "",
                ...(meta.agentPreset ? { agentPreset: meta.agentPreset } : {}),
                ...(meta.label ? { label: meta.label } : {}),
                ...(meta.provider ? { provider: meta.provider } : {}),
              });
            }
          }
        }
      }),
    );
    this.subscriptions.push(
      ctx.on("session/event", (session, event) => {
        const sessionId = String(session.id);
        if (!this.tracked.has(sessionId)) return;
        const inherited =
          this.inheritedEventCount.get(sessionId) ??
          session.inheritedEventCount ??
          0;
        if (event.seq < inherited) return;
        if (!this.roots.has(sessionId)) {
          let labelChanged = false;
          if (
            event.type === "subagent/descriptor" &&
            typeof event.data.label === "string" &&
            event.data.label
          ) {
            labelChanged = this.updateChildLabel(sessionId, { label: event.data.label });
          } else if (
            event.type === "agent-preset/selected" &&
            typeof event.data.agentPreset === "string" &&
            event.data.agentPreset
          ) {
            labelChanged = this.updateChildLabel(sessionId, {
              agentPreset: event.data.agentPreset,
            });
          }
          if (labelChanged) {
            const rootId = this.rootForId(sessionId);
            if (rootId) this.scheduleJobsRefresh(rootId);
          }
        }
        // Tag the committed steer message with the host client ID before any await,
        // keeping the tag in the same notification payload as the event so a
        // reordered RPC response cannot separate them.
        const steerClientMessageId =
          event.type === "user/message"
            ? this.takeSteerCorrelation(sessionId, record(event.data).id)
            : undefined;
        // Queue the complete pending payload now so a later RPC response cannot
        // overtake this event while its images are being materialized.
        // A stopped projection can no longer publish changes. Refresh before
        // the provider computes final turn metrics from its cached readings.
        if (event.type === "turn/end") this.publishUsage(session);
        if (event.type !== "tool/result") {
          notify("session.event", {
            sessionId,
            event,
            images: [],
            ...(steerClientMessageId ? { clientMessageId: steerClientMessageId } : {}),
          });
          return;
        }
        const message = imageMessageOf(event);
        if (message === undefined) {
          notify("session.event", { sessionId, event, images: [] });
          return;
        }
        notify("session.event", this.materializeImages(message).then((images) => ({
          sessionId,
          event,
          images,
        })));
      }),
    );
    this.subscriptions.push(
      ctx.on("agent/inbox/discarded", ({ agent, message }) => {
        // DSH emits this only when an ordinary removal or `clear()` drops pending
        // input (claiming emits `agent/inbox/claimed` instead), so a discard is a
        // steer that will never become a `user/message`. Drop its correlation so it
        // cannot alias a later message on this session; guard the private payload.
        const id = (message as { id?: unknown } | undefined)?.id;
        if (typeof id !== "string") return;
        this.owned.get(String(agent.id))?.steerCorrelations.delete(id);
      }),
    );
    this.subscriptions.push(
      ctx.on("agent/assistant-stream", ({ agent, frame }) => {
        if (this.tracked.has(String(agent.id)))
          notify("session.stream", { sessionId: String(agent.id), frame });
      }),
    );
    this.subscriptions.push(
      ctx.on("agent/status", ({ agent, status }) => {
        if (this.tracked.has(String(agent.id)))
          notify("session.status", { sessionId: String(agent.id), status });
      }),
    );
    // Usage rides the projection change feed rather than the session event
    // stream: it fires exactly when the harness's token fold moves, so no
    // session-event name has to be guessed and an idle session costs nothing.
    const projections = ctx.get("sessionProjections");
    if (projections) {
      this.subscriptions.push(
        projections.onChanged((session, key) => {
          if (key === "tokenUsage" || key === "contextPressure") {
            this.publishUsage(session);
          }
        }),
      );
    }
    // The approval service borrows the execution signal and call ID from DSH.
    // Several parallel calls may share a caller signal.
    const awaitingApproval = new WeakMap<AbortSignal, Map<string, { agent: HostAgent; name: string; mcp: McpToolIdentity }>>();
    if (mcpServers?.size) {
      this.subscriptions.push(ctx.on("tools/pre-execute", async (exec, next) => {
        const { agent, definition, name, callId, signal } = exec;
        if (!agent || !definition || !this.rootFor(agent)) return next();
        const mcp = registeredMcpTool(mcpServers, definition, name);
        if (!mcp) return next();
        this.notify("session.mcp_tool", { sessionId: String(agent.id), callId, name, mcp });
        const decision = await next();
        if (decision.kind === "ask") {
          const calls = awaitingApproval.get(signal) ?? new Map();
          calls.set(callId, { agent, name, mcp });
          awaitingApproval.set(signal, calls);
        }
        return decision;
      }, { prepend: true }));
    }
    this.subscriptions.push(
      ctx.on("approval/request", (request, next) => {
        const sessionId = this.rootFor(request.agent);
        if (!sessionId) return next();
        const calls = request.signal && awaitingApproval.get(request.signal);
        const call = request.callId ? calls?.get(request.callId) : undefined;
        const mcp = call?.agent === request.agent && call.name === request.toolName ? call.mcp : undefined;
        if (mcp && request.callId) calls?.delete(request.callId);
        if (mcp && this.preapproved.get(sessionId)?.some((grant) => grant.server === mcp.server && grant.tool === mcp.tool))
          return Promise.resolve("allowed-once" as const);
        return this.ask(
          {
            sessionId,
            requestId: randomUUID(),
            kind: "approval",
            toolName: request.toolName,
            ...(mcp ? { mcp } : {}),
            callId: request.callId,
            reason: request.reason,
          },
          request.signal,
        ).then((value) => {
          if (typeof value !== "string")
            throw new Error("Unexpected approval response");
          return value;
        });
      }),
    );
    this.subscriptions.push(
      ctx.on("user-questions/request", (request, next) => {
        const sessionId = this.rootFor(request.agent);
        if (!sessionId) return next();
        return this.ask(
          {
            sessionId,
            requestId: randomUUID(),
            kind: "questions",
            questions: request.questions,
          },
          request.signal,
        ).then((value) => {
          if (typeof value === "string")
            throw new Error("Unexpected question response");
          return value;
        });
      }),
    );
    this.subscriptions.push(
      ...this.subagentRuns.observeHost(ctx, (childId) =>
        this.rootForId(childId),
      ),
    );
    const jobsService = this.jobsService();
    if (jobsService?.events && typeof jobsService.events.subscribe === "function") {
      this.subscriptions.push(
        jobsService.events.subscribe({ owners: "all" }, (event) => {
          // Output chunks never change the roster; preview readers pull via readAt.
          if (event.type === "output" || !event.job) return;
          const id = String(event.job.id);
          const owner = event.job.owner === undefined ? undefined : String(event.job.owner);
          if (event.type === "settled" || event.type === "removed") {
            this.activeJobIds.delete(id);
          } else {
            this.activeJobIds.set(id, owner);
          }
          if (owner === undefined) {
            for (const rootId of this.roots) this.scheduleJobsRefresh(rootId);
            return;
          }
          const rootId = this.rootForId(owner);
          if (rootId) this.scheduleJobsRefresh(rootId);
        }),
      );
    }
  }

  /**
   * Fold the harness's token projections into one plain usage reading.
   *
   * `tokenUsage` and `contextPressure` carry the figures Paseo renders; the
   * token projection also supplies the cache-write count the plugin uses for
   * its cache-hit metric. Returns undefined when no projection registry is
   * mounted, the snapshot fails, or nothing measured has landed yet: a profile
   * without them degrades to no usage rather than failing the turn.
   */
  private readUsage(session: HostSession): BridgeUsage | undefined {
    const projections = this.ctx.get("sessionProjections");
    if (!projections) return undefined;
    let snapshot: ReturnType<typeof projections.snapshot>;
    try {
      snapshot = projections.snapshot(session, [
        "tokenUsage",
        "contextPressure",
      ]);
    } catch {
      return undefined;
    }
    const tokens = (snapshot.meta?.tokenUsage?.error ? undefined : snapshot.values.tokenUsage) as
      | {
          uncachedInputTokens?: number;
          outputTokens?: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        }
      | undefined;
    const pressure = (snapshot.meta?.contextPressure?.error ? undefined : snapshot.values.contextPressure) as
      | {
          contextWindow?: number;
          pressureTokens?: number;
          projectedTokens?: number;
        }
      | undefined;
    const usage: BridgeUsage = snapshot.meta?.tokenUsage?.error || snapshot.meta?.contextPressure?.error
      ? { replacePrevious: true }
      : {};
    if (typeof tokens?.uncachedInputTokens === "number")
      usage.inputTokens = tokens.uncachedInputTokens;
    if (typeof tokens?.cacheReadTokens === "number")
      usage.cachedInputTokens = tokens.cacheReadTokens;
    if (typeof tokens?.cacheWriteTokens === "number")
      usage.cacheWriteTokens = tokens.cacheWriteTokens;
    if (typeof tokens?.outputTokens === "number")
      usage.outputTokens = tokens.outputTokens;
    // `projectedTokens` folds the shadow price of an adjacent compaction into
    // the last request's prompt size, so the meter drops as soon as a
    // compaction lands instead of waiting for the next request. dsh before
    // 0.2.1 writes no shadow price and the field is absent: fall back to the
    // raw prompt size.
    const used =
      typeof pressure?.projectedTokens === "number"
        ? pressure.projectedTokens
        : pressure?.pressureTokens;
    if (typeof used === "number") usage.contextWindowUsedTokens = used;
    if (typeof pressure?.contextWindow === "number")
      usage.contextWindowMaxTokens = pressure.contextWindow;
    // The units materialize at zero before any provider usage lands, so a
    // payload carrying no measured token is warm-up noise, not a reading.
    const measured =
      (usage.inputTokens ?? 0) > 0 ||
      (usage.cachedInputTokens ?? 0) > 0 ||
      (usage.outputTokens ?? 0) > 0 ||
      (usage.contextWindowUsedTokens ?? 0) > 0;
    return measured || usage.replacePrevious ? usage : undefined;
  }

  /** Publish one root session's usage, skipping an unchanged fold. */
  private publishUsage(session: HostSession): void {
    const sessionId = String(session.id);
    if (!this.roots.has(sessionId)) return;
    const usage = this.readUsage(session);
    if (!usage) return;
    const signature = JSON.stringify(usage);
    if (this.lastUsage.get(sessionId) === signature) return;
    this.lastUsage.set(sessionId, signature);
    this.notify("session.usage", { sessionId, usage });
  }

  private rootFor(agent: HostAgent | undefined): string | undefined {
    return agent && this.rootForId(String(agent.id), agent);
  }

  private rootForId(
    sessionId: string,
    agent = this.ctx.get("agents")?.get(sessionId),
  ): string | undefined {
    let id: string | undefined = sessionId;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      if (this.roots.has(id)) return id;
      seen.add(id);
      id = this.parent.get(id) ??
        (id === agent?.id && agent.session.header.origin !== "side" ? agent.session.header.parentSession : undefined);
    }
    return undefined;
  }

  private trackChildSession(
    rootId: string,
    sessionId: string,
    parentSessionId: string,
    inheritedEventCount?: number,
  ): void {
    this.parent.set(sessionId, parentSessionId);
    if (typeof inheritedEventCount === "number" && inheritedEventCount >= 0) {
      this.inheritedEventCount.set(sessionId, inheritedEventCount);
    }
    this.tracked.add(sessionId);
    let children = this.childrenByRoot.get(rootId);
    if (!children) {
      children = new Set();
      this.childrenByRoot.set(rootId, children);
    }
    children.add(sessionId);
  }

  private clearRootChildren(rootId: string): void {
    const children = this.childrenByRoot.get(rootId);
    if (!children) return;
    this.childrenByRoot.delete(rootId);
    for (const childId of children) {
      this.tracked.delete(childId);
      this.childLabels.delete(childId);
      this.lastUsage.delete(childId);
      this.inheritedEventCount.delete(childId);
    }
  }

  private updateChildLabel(
    sessionId: string,
    patch: { label?: string; agentPreset?: string },
  ): boolean {
    const previous = this.childLabels.get(sessionId);
    const before = previous?.label ?? previous?.agentPreset;
    const next = {
      label: patch.label ?? previous?.label,
      agentPreset: patch.agentPreset ?? previous?.agentPreset,
    };
    if (!next.label && !next.agentPreset) return false;
    this.childLabels.set(sessionId, next);
    return (next.label ?? next.agentPreset) !== before;
  }

  private childLabel(sessionId: string): string | undefined {
    const entry = this.childLabels.get(sessionId);
    return entry?.label ?? entry?.agentPreset;
  }

  private cancelJobsFlushTimer(rootId: string): void {
    const timer = this.jobsFlushTimers.get(rootId);
    if (timer) {
      clearTimeout(timer);
      this.jobsFlushTimers.delete(rootId);
    }
  }

  private clearRootJobs(rootId: string): void {
    this.cancelJobsFlushTimer(rootId);
    this.lastJobsPayload.delete(rootId);
  }

  private jobsService(): HostServices["jobs"] {
    try {
      return this.ctx.get("jobs");
    } catch {
      return undefined;
    }
  }

  private jobCallers(rootId: string): string[] {
    return [rootId, ...(this.childrenByRoot.get(rootId) ?? [])];
  }

  private scheduleJobsRefresh(rootId: string): void {
    if (
      this.stopping ||
      this.closing.has(rootId) ||
      !this.roots.has(rootId) ||
      this.jobsFlushTimers.has(rootId)
    ) {
      return;
    }
    const timer = setTimeout(() => {
      this.jobsFlushTimers.delete(rootId);
      this.publishSessionJobs(rootId);
    }, JOBS_FLUSH_MS);
    timer.unref?.();
    this.jobsFlushTimers.set(rootId, timer);
  }

  private publishSessionJobs(rootId: string): void {
    this.cancelJobsFlushTimer(rootId);
    if (
      this.stopping ||
      this.closing.has(rootId) ||
      !this.roots.has(rootId) ||
      !this.owned.has(rootId)
    ) {
      return;
    }
    const { supported, jobs } = this.collectSessionJobs(rootId);
    if (!supported) return;
    const signature = JSON.stringify(jobs);
    if (this.lastJobsPayload.get(rootId) === signature) return;
    this.lastJobsPayload.set(rootId, signature);
    this.notify("session.jobs", { sessionId: rootId, jobs });
  }

  private toBridgeJobSummary(
    view: HostJobView,
    rootId: string,
    canReadOutput: boolean,
    canStopRegistry: boolean,
  ): BridgeJobSummary | undefined {
    if (!view || typeof view.id !== "string" || !view.id.trim()) return undefined;
    if (!BRIDGE_JOB_STATUSES.has(view.status)) return undefined;
    const owner = view.owner === undefined ? undefined : String(view.owner);
    let ownerKind: BridgeJobSummary["ownerKind"];
    let ownerSessionId: string | undefined;
    let ownerLabel: string | undefined;
    if (owner === undefined) {
      ownerKind = "shared";
    } else if (owner === rootId) {
      ownerKind = "root";
      ownerSessionId = rootId;
    } else if (this.childrenByRoot.get(rootId)?.has(owner)) {
      ownerKind = "subagent";
      ownerSessionId = owner;
      ownerLabel = this.childLabel(owner);
    } else {
      return undefined;
    }
    const id = view.id;
    const kind = typeof view.kind === "string" && view.kind ? view.kind : "job";
    const label = typeof view.label === "string" && view.label ? view.label : id;
    const active = view.status === "running" || view.status === "stopping";
    const startedAt =
      typeof view.startedAt === "number" && Number.isFinite(view.startedAt)
        ? view.startedAt
        : 0;
    const finishedAt =
      typeof view.finishedAt === "number" && Number.isFinite(view.finishedAt)
        ? view.finishedAt
        : undefined;
    const outputTotalBytes =
      typeof view.output?.total === "number" &&
      Number.isSafeInteger(view.output.total) &&
      view.output.total >= 0
        ? view.output.total
        : 0;
    const outputEarliestBytes =
      typeof view.output?.earliest === "number" &&
      Number.isSafeInteger(view.output.earliest) &&
      view.output.earliest >= 0
        ? view.output.earliest
        : 0;
    return {
      id,
      kind,
      label,
      status: view.status,
      ownerKind,
      ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
      ...(ownerLabel !== undefined ? { ownerLabel } : {}),
      ...(typeof view.progress === "string" && view.progress ? { progress: view.progress } : {}),
      ...(typeof view.detail === "string" && view.detail ? { detail: view.detail } : {}),
      startedAt,
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      outputTotalBytes,
      outputEarliestBytes,
      canReadOutput,
      canStop: canStopRegistry && active,
    };
  }

  private listJobViews(
    rootId: string,
    jobsService: NonNullable<HostServices["jobs"]>,
  ): BridgeJobSummary[] {
    if (typeof jobsService.list !== "function") return [];
    const canReadOutput = typeof jobsService.readAt === "function";
    const canStopRegistry = typeof jobsService.kill === "function";
    const seen = new Map<string, BridgeJobSummary>();
    for (const caller of this.jobCallers(rootId)) {
      let rows: HostJobView[];
      try {
        rows = jobsService.list(caller);
      } catch {
        continue;
      }
      if (!Array.isArray(rows)) continue;
      for (const view of rows) {
        if (!view || typeof view.id !== "string" || seen.has(view.id)) continue;
        const mapped = this.toBridgeJobSummary(view, rootId, canReadOutput, canStopRegistry);
        if (mapped) seen.set(mapped.id, mapped);
      }
    }
    return [...seen.values()];
  }

  private findSessionJob(
    rootId: string,
    jobId: string,
    jobsService: NonNullable<HostServices["jobs"]>,
  ): BridgeJobSummary | undefined {
    const canReadOutput = typeof jobsService.readAt === "function";
    const canStopRegistry = typeof jobsService.kill === "function";
    const callers = this.jobCallers(rootId);
    if (typeof jobsService.get === "function") {
      for (const caller of callers) {
        try {
          const view = jobsService.get(jobId, caller);
          const mapped = this.toBridgeJobSummary(
            view,
            rootId,
            canReadOutput,
            canStopRegistry,
          );
          if (mapped) return mapped;
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            (error as { code?: unknown }).code === "JOB_NOT_FOUND"
          ) {
            return undefined;
          }
        }
      }
      return undefined;
    }
    return this.listJobViews(rootId, jobsService).find((job) => job.id === jobId);
  }

  private collectSessionJobs(
    rootId: string,
  ): { supported: boolean; jobs: BridgeJobSummary[] } {
    const jobsService = this.jobsService();
    if (!jobsService || typeof jobsService.list !== "function") {
      return { supported: false, jobs: [] };
    }
    const all = this.listJobViews(rootId, jobsService);
    const active: BridgeJobSummary[] = [];
    const settled: BridgeJobSummary[] = [];
    for (const job of all) {
      if (job.status === "running" || job.status === "stopping") active.push(job);
      else settled.push(job);
    }
    active.sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id));
    settled.sort(
      (left, right) =>
        (right.finishedAt ?? right.startedAt) - (left.finishedAt ?? left.startedAt) ||
        left.id.localeCompare(right.id),
    );
    return {
      supported: true,
      jobs: [...active, ...settled.slice(0, MAX_RETAINED_SETTLED_JOBS)],
    };
  }

  private listSessionJobs(sessionId: string): { supported: boolean; jobs: BridgeJobSummary[] } {
    const rootId = String(this.agent(sessionId).id);
    const result = this.collectSessionJobs(rootId);
    // Seed the coalescing baseline from the same snapshot the subscriber receives,
    // so a job that starts and ends during a later flush cannot be resurrected by
    // comparing against an older open-time baseline.
    if (result.supported && !this.lastJobsPayload.has(rootId)) {
      this.lastJobsPayload.set(rootId, JSON.stringify(result.jobs));
    }
    return result;
  }

  private boundOutputChunks(
    rawChunks: readonly BridgeJobOutputChunk[],
  ): { chunks: BridgeJobOutputChunk[]; trimmedHead: boolean } {
    let remaining = MAX_BRIDGE_JOB_OUTPUT_BYTES;
    const kept: BridgeJobOutputChunk[] = [];
    let trimmedHead = false;
    for (let index = rawChunks.length - 1; index >= 0; index -= 1) {
      const chunk = rawChunks[index]!;
      if (remaining <= 0) {
        if (chunk.text.length > 0) trimmedHead = true;
        continue;
      }
      const bytes = Buffer.from(chunk.text, "utf8");
      if (bytes.length <= remaining) {
        kept.push(chunk);
        remaining -= bytes.length;
        continue;
      }
      let start = bytes.length - remaining;
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      kept.push({
        ...chunk,
        text: bytes.subarray(start).toString("utf8"),
        gapBefore: true,
      });
      trimmedHead = true;
      remaining = 0;
    }
    kept.reverse();
    if (trimmedHead && kept.length > 0 && kept[0]!.gapBefore !== true) {
      kept[0] = { ...kept[0]!, gapBefore: true };
    }
    return { chunks: kept, trimmedHead };
  }

  private readSessionJobOutput(
    sessionId: string,
    jobId: string,
    fromByte: number,
  ): BridgeJobOutputSlice {
    const rootId = String(this.agent(sessionId).id);
    const jobsService = this.jobsService();
    if (!jobsService) {
      return { job: null, chunks: [], nextByte: fromByte, lossy: false };
    }
    const found = this.findSessionJob(rootId, jobId, jobsService);
    if (!found || typeof jobsService.readAt !== "function") {
      return { job: found ?? null, chunks: [], nextByte: fromByte, lossy: false };
    }
    const caller = found.ownerSessionId;
    let slice;
    try {
      slice = jobsService.readAt(jobId, fromByte, caller);
    } catch {
      // The job is still known; a transient read failure must not mark it missing.
      return { job: found, chunks: [], nextByte: fromByte, lossy: false };
    }
    let latestJob: BridgeJobSummary | null = found;
    if (typeof jobsService.get === "function") {
      try {
        const refreshed = jobsService.get(jobId, caller);
        latestJob =
          this.toBridgeJobSummary(
            refreshed,
            rootId,
            true,
            typeof jobsService.kill === "function",
          ) ?? found;
      } catch {
        latestJob = found;
      }
    }
    const rawChunks: BridgeJobOutputChunk[] = [];
    for (const chunk of slice.chunks) {
      const channel =
        chunk.channel === "stdout" ||
        chunk.channel === "stderr" ||
        chunk.channel === "log"
          ? chunk.channel
          : undefined;
      rawChunks.push({
        at: chunk.at,
        text: chunk.text,
        ...(channel !== undefined ? { channel } : {}),
        ...(chunk.gapBefore === true ? { gapBefore: true } : {}),
      });
    }
    const bounded = this.boundOutputChunks(rawChunks);
    return {
      job: latestJob,
      chunks: bounded.chunks,
      nextByte: slice.next,
      lossy: Boolean(slice.lossy) || bounded.trimmedHead,
    };
  }

  private killSessionJob(
    sessionId: string,
    jobId: string,
  ): { outcome: "requested" | "already-finished" | "not-found" } {
    const rootId = String(this.agent(sessionId).id);
    const jobsService = this.jobsService();
    if (!jobsService || typeof jobsService.kill !== "function") {
      return { outcome: "not-found" };
    }
    const found = this.findSessionJob(rootId, jobId, jobsService);
    if (!found) return { outcome: "not-found" };
    const outcome = jobsService.kill(
      jobId,
      found.ownerSessionId,
      "cancelled by the user",
    );
    this.publishSessionJobs(rootId);
    return { outcome };
  }

  private ask(
    request: InteractionRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome | { answers: QuestionAnswer[] }> {
    if (
      signal?.aborted ||
      this.stopping ||
      this.closing.has(request.sessionId)
    ) {
      return request.kind === "approval"
        ? Promise.resolve("cancelled")
        : Promise.reject(cancelledQuestion());
    }
    return new Promise((resolve, reject) => {
      const abort = () => finish();
      const finish = (
        value?: ApprovalOutcome | { answers: QuestionAnswer[] },
      ) => {
        if (!this.interactions.delete(request.requestId)) return;
        signal?.removeEventListener("abort", abort);
        this.notify("interaction.closed", {
          requestId: request.requestId,
          sessionId: request.sessionId,
        });
        if (value !== undefined) resolve(value);
        else if (request.kind === "approval") resolve("cancelled");
        else reject(cancelledQuestion());
      };
      this.interactions.set(request.requestId, { request, finish });
      signal?.addEventListener("abort", abort, { once: true });
      this.notify("interaction.request", request);
    });
  }

  async catalog(): Promise<BridgeCatalog> {
    const llm = this.ctx.get("llm");
    const presets = this.ctx.get("agentPresets");
    const permission = this.ctx.get("permissionPresets");
    const models: BridgeCatalog["models"] = [];
    const configuredDefault = selection(
      this.ctx.get("agentDefaultModel")?.currentSelection(),
    );
    for (const provider of llm.listProviders()) {
      try {
        for (const model of await llm.listModels(provider.id)) {
          let reasoning;
          try {
            reasoning = (await llm.resolveModelInfo?.(provider.id, model.id))?.reasoning;
          } catch {
            /* Optional capability discovery may be unavailable for this route. */
          }
          models.push({
            id: `${provider.id}/${model.id}`,
            provider: provider.id,
            model: model.id,
            name: model.name ?? model.id,
            providerName: provider.name ?? provider.id,
            reasoningEfforts: reasoning?.efforts,
            defaultEffort: reasoning?.defaultEffort,
          });
        }
      } catch {
        /* One unconfigured provider must not hide the other configured routes. */
      }
    }
    const presetsList = await presets.list();
    const defaultModel = resolveDefaultModel(models, configuredDefault);
    const defaultModelFallback =
      configuredDefault !== undefined &&
      defaultModel !== undefined &&
      (defaultModel.provider !== configuredDefault.provider ||
        defaultModel.model !== configuredDefault.model);
    const result: BridgeCatalog = {
      models,
      presets: presetsList
        .filter((preset) => !preset.broken)
        .map((preset) => ({
          id: preset.id,
          name: preset.name,
          description: preset.description,
        })),
      defaultModel,
      ...(defaultModelFallback ? { defaultModelFallback: true } : {}),
      defaultPreset: presets.defaultId,
      ...(permission && this.ctx.get("commands")
        ? {
            permissionPresets: permission.names.map((id) => {
              const option = permission.optionOf(id);
              return {
                id,
                name: option.name,
                ...(option.description
                  ? { description: option.description }
                  : {}),
              };
            }),
            defaultPermissionPreset: permission.defaultPreset,
          }
        : {}),
    };
    this.catalogDefault = { model: defaultModel };
    return result;
  }

  async handle<K extends keyof BridgeMethods>(
    method: K,
    input: unknown = {},
  ): Promise<BridgeMethods[K]["result"]> {
    if (this.stopping && method !== "bridge.shutdown")
      throw new Error("Bridge is shutting down");
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Method params must be an object");
    const params = record(input);
    let result: unknown;
    switch (method) {
      case "bridge.initialize": {
        const missing = missingHostSurface(this.ctx);
        if (missing.length > 0 || this.lightweight) {
          result = { protocolVersion: 1, profile: this.profile, capabilities: {
            stream: true, approvals: false, questions: false, history: true, cancel: true,
          }, catalog: { models: [], presets: [] }, ...(missing.length ? { missing } : {}) } satisfies BridgeInitializeResult;
          break;
        }
        if (!this.skipSubagentInitialization) {
          try {
            await this.subagentSettings.initialize();
            this.subagentSettingsInitializationError = undefined;
          } catch (error) {
            this.subagentSettingsInitializationError = new Error(
              `Subagent settings initialization failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            console.error(this.subagentSettingsInitializationError.message);
          }
        }
        result = {
          protocolVersion: 1,
          profile: this.profile,
          capabilities: {
            stream: true,
            approvals: Boolean(this.ctx.get("approval")),
            questions: Boolean(this.ctx.get("userQuestions")),
            history: true,
            cancel: true,
            teamMode: Boolean(this.agentTeams()),
          },
          catalog: await this.catalog(),
        } satisfies BridgeInitializeResult;
        break;
      }
      case "subagent.settings.read":
        if (this.subagentSettingsInitializationError) throw this.subagentSettingsInitializationError;
        result = await this.subagentSettings.read();
        break;
      case "subagent.settings.save":
        result = await this.subagentSettings.save(params);
        this.subagentSettingsInitializationError = undefined;
        break;
      case "model-import.preview":
        result = await this.modelImport.preview();
        break;
      case "model-import.apply":
        result = await this.modelImport.apply(params);
        break;
      case "session.list":
        result = { sessions: await this.listSessions(listParams(params)) };
        break;
      case "session.read": {
        const snapshot = await this.ctx
          .get("sessionQuery")
          .readSession(nonempty(params.sessionId, "sessionId"));
        result = {
          ...snapshot,
          events: await this.withEventImages(snapshot.events),
        };
        break;
      }
      case "session.open":
        result = await this.open(validateOpen(params));
        break;
      case "session.prompt":
      case "session.steer": {
        const agent = this.agent(params.sessionId);
        const content = await this.admitContent(agent, validateContent(params.content));
        const id = randomUUID();
        const message = Object.freeze({
          id,
          role: "user",
          source: Object.freeze({ kind: "user" }),
          content: Object.freeze(content),
        });
        if (method === "session.steer") {
          // Register before `agent.steer`: DSH may emit the committed `user/message`
          // before this RPC returns, so a response-time mapping would miss it.
          const clientMessageId =
            typeof params.clientMessageId === "string" && params.clientMessageId
              ? params.clientMessageId
              : undefined;
          // `admitContent` awaited above, so a concurrent close may already have
          // removed the owned entry; register only while the session is still owned.
          const entry = this.owned.get(String(agent.id));
          if (clientMessageId && entry) entry.steerCorrelations.set(id, clientMessageId);
          try {
            agent.steer(message);
          } catch (error) {
            entry?.steerCorrelations.delete(id);
            throw error;
          }
        } else {
          agent.followup(message);
        }
        result = { messageId: id };
        break;
      }
      case "session.configure": {
        const agent = this.agent(params.sessionId);
        const entry = this.owned.get(String(agent.id))!;
        if (agent.status !== "idle")
          throw new Error("Configuration requires an idle session");
        const teams = this.agentTeams();
        if (params.teamMode !== undefined) {
          if (typeof params.teamMode !== "boolean")
            throw new Error("teamMode must be boolean");
          if (!teams)
            throw new Error("Agent Teams are unavailable in this profile");
        }
        const model =
          params.model === undefined ? undefined : validateModel(params.model);
        const preset =
          params.preset === undefined
            ? undefined
            : nonempty(params.preset, "preset");
        const permissionPreset =
          params.permissionPreset === undefined
            ? undefined
            : nonempty(params.permissionPreset, "permissionPreset");
        if (preset)
          entry.preset = await this.ctx
            .get("agentPresets")
            .select(agent, preset);
        if (model) agent.model.select(model);
        if (permissionPreset)
          await this.setPermissionPreset(agent, permissionPreset);
        if (typeof params.teamMode === "boolean" && teams)
          await teams.setEnabled(agent, params.teamMode);
        result = {
          model: agent.model.current(),
          preset: entry.preset,
          permissionPreset: this.ctx
            .get("permissionPresets")
            ?.current(agent.session),
          ...(teams ? { teamMode: teams.isEnabled(agent) } : {}),
        };
        break;
      }
      case "session.commands":
        result = { commands: await this.slashCommands(this.agent(params.sessionId)) };
        break;
      case "session.command":
        result = await this.runCommand(
          this.agent(params.sessionId),
          nonempty(params.name, "name"),
          typeof params.arguments === "string" ? params.arguments : "",
        );
        break;
      case "session.rename": {
        const agent = this.agent(params.sessionId);
        const titles = this.ctx.get("sessionTitle");
        if (!titles)
          throw new Error("Session titles are unavailable in this profile");
        titles.rename(agent.session, nonempty(params.title, "title"));
        result = {};
        break;
      }
      case "session.cancel":
        this.commandAborts.get(nonempty(params.sessionId, "sessionId"))?.abort();
        this.agent(params.sessionId).cancel(
          { kind: "user" },
          { keepInbox: false },
        );
        result = {};
        break;
      case "session.can_stop_runtime":
        result = {
          canStop: await this.canStopRuntime(
            nonempty(params.sessionId, "sessionId"),
          ),
        };
        break;
      case "session.jobs.list":
        result = this.listSessionJobs(nonempty(params.sessionId, "sessionId"));
        break;
      case "session.jobs.output": {
        const fromByte = params.fromByte === undefined ? 0 : params.fromByte;
        if (
          typeof fromByte !== "number" ||
          !Number.isSafeInteger(fromByte) ||
          fromByte < 0
        ) {
          throw new Error("fromByte must be a non-negative integer");
        }
        result = this.readSessionJobOutput(
          nonempty(params.sessionId, "sessionId"),
          nonempty(params.jobId, "jobId"),
          fromByte,
        );
        break;
      }
      case "session.jobs.kill":
        result = this.killSessionJob(
          nonempty(params.sessionId, "sessionId"),
          nonempty(params.jobId, "jobId"),
        );
        break;
      case "session.close":
        await this.close(nonempty(params.sessionId, "sessionId"));
        result = {};
        break;
      case "interaction.respond":
        this.respond(params);
        result = {};
        break;
      case "bridge.shutdown":
        result = await this.shutdown();
        break;
      default:
        throw new Error(`Unsupported bridge method: ${String(method)}`);
    }
    return result as BridgeMethods[K]["result"];
  }

  /**
   * Images for one tool result. A failure here must not cost the tool card or the
   * rest of the turn, so every outcome is reported per block and the promise
   * never rejects.
   */
  private materializeImages(message: JsonObject): Promise<ToolImageOutcome[]> {
    return materializeToolImages(this.ctx, this.imagesDir, message).catch(
      (): ToolImageOutcome[] => [],
    );
  }

  /** Attach materialized tool-result image outcomes to historical events for replay. */
  private async withEventImages(
    events: readonly DshSessionEvent[],
  ): Promise<DshSessionEvent[]> {
    return Promise.all(
      events.map(async (event) => {
        if (event.type !== "tool/result") return event;
        const message = imageMessageOf(event);
        if (message === undefined) return event;
        const images = await this.materializeImages(message);
        return images.length > 0 ? { ...event, images } : event;
      }),
    );
  }

  /** Store images and files as durable DSH attachments, in prompt order. */
  private async admitContent(
    agent: HostAgent,
    parts: PromptPart[],
  ): Promise<object[]> {
    if (parts.some((part) => part.type === "image")) {
      const model = agent.model.current();
      const info = model
        ? await this.ctx.get("llm").resolveModelInfo?.(model.provider, model.model)
        : undefined;
      if (info?.inputModalities && !info.inputModalities.includes("image"))
        throw new Error(`Model "${model!.model}" does not support image input`);
    }
    const attachments = () => {
      const service = this.ctx.get("attachments");
      if (!service) throw new Error("Attachments are unavailable in this profile");
      return service;
    };
    // Stores are independent; Promise.all keeps prompt order.
    return Promise.all(
      parts.map(async (part) => {
        if (part.type === "text") return Object.freeze({ type: "text", text: part.text });
        if (part.type === "image") {
          const attachment = await attachments().saveImage({
            data: Buffer.from(part.data, "base64"),
            mediaType: part.mediaType,
            ...(part.name ? { name: part.name } : {}),
          });
          return Object.freeze({ type: "image", attachment });
        }
        const attachment = await attachments().saveFile({
          data: await readFile(part.path),
          name: part.name ?? basename(part.path),
        });
        return Object.freeze({ type: "file", attachment });
      }),
    );
  }

  /**
   * List native sessions for Paseo's import picker.
   *
   * `readTitleSnapshots` decodes each requested session's log to fold its
   * title, which costs seconds per hundred sessions on a large history, so
   * titles are folded only for the rows this call returns: cwd and query
   * filter first, then newest first, then the limit. Folded titles are cached
   * for this bridge's lifetime; a title renamed outside Paseo keeps its cached
   * value until the bridge is replaced, while live sessions carry their header
   * title regardless.
   */
  private async listSessions(
    params: { cwd?: string; query?: string; limit?: number },
  ): Promise<SessionSummary[]> {
    const query = this.ctx.get("sessionQuery");
    const records = await query.listSessions();
    let sessions = records
      .map((record) => ({ ...record.header }))
      .filter((session) => !params.cwd || session.cwd === params.cwd);
    if (params.query) {
      // A title query needs every title, so this path folds the whole history.
      await this.foldTitles(query, sessions);
      const needle = params.query.toLowerCase();
      sessions = sessions.filter(
        (session) =>
          session.title?.toLowerCase().includes(needle) ||
          session.id.toLowerCase().includes(needle),
      );
    }
    sessions.sort((left, right) => right.createdAt - left.createdAt);
    if (params.limit !== undefined && sessions.length > params.limit)
      sessions = sessions.slice(0, params.limit);
    await this.foldTitles(query, sessions);
    return sessions;
  }

  /** Fill in cached titles, reading only the sessions this bridge has not folded yet. */
  private async foldTitles(
    query: HostServices["sessionQuery"],
    sessions: SessionSummary[],
  ): Promise<void> {
    if (typeof query.readTitleSnapshots !== "function") return;
    // The official bulk title read owns live/cold source and validation. A
    // header that already carries a title is live and needs no fold at all.
    const missing = sessions.filter(
      (session) => !session.title && !this.titles.has(session.id),
    );
    if (missing.length > 0) {
      const titles = await query.readTitleSnapshots(
        missing.map((session) => session.id),
      );
      for (let i = 0; i < missing.length; i++) {
        const result = titles[i];
        const title =
          result?.status === "fulfilled"
            ? result.value.title?.title
            : undefined;
        if (typeof title === "string") this.titles.set(missing[i]!.id, title);
      }
    }
    for (const session of sessions) {
      const title = this.titles.get(session.id);
      if (title !== undefined) session.title = title;
    }
  }

  /** Registered commands first; a skill never shadows a command of the same name. */
  private async slashCommands(agent: HostAgent): Promise<SlashCommand[]> {
    const commands: SlashCommand[] = (this.ctx.get("commands")?.list(agent) ?? []).map(
      (command) => ({
        name: command.name,
        description: command.description,
        ...(command.input?.hint ? { argumentHint: command.input.hint } : {}),
        kind: "command" as const,
      }),
    );
    const taken = new Set(commands.map((command) => command.name));
    const registry =
      this.ctx.get("agentPresets").serviceFor?.(agent, "skills") ??
      this.ctx.get("skills");
    let skills: SlashCommand[] = [];
    try {
      skills = (
        (await registry?.list({
          cwd: agent.session.header.cwd,
          scope: agent,
        })) ?? []
      )
        .filter(
          (skill) =>
            skill.invocation?.userInvocable === true &&
            typeof skill.name === "string" &&
            !taken.has(skill.name),
        )
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          kind: "skill" as const,
        }));
    } catch {
      // A failed skill read degrades to commands only.
    }
    return [...commands, ...skills].sort((left, right) =>
      left.name < right.name ? -1 : 1,
    );
  }

  private async runCommand(
    agent: HostAgent,
    name: string,
    args: string,
  ): Promise<BridgeMethods["session.command"]["result"]> {
    const commands = this.ctx.get("commands");
    if (!commands) throw new Error("Commands are unavailable in this profile");
    const sessionId = String(agent.id);
    if (this.commandAborts.has(sessionId))
      throw new Error("A DSH command is already running");
    const abort = new AbortController();
    this.commandAborts.set(sessionId, abort);
    try {
      const execution = await commands.execute(
        agent,
        slashLine(name, args),
        [],
        abort.signal,
      );
      if (!execution) throw new Error(`Unknown DSH command: /${name}`);
      // Handlers such as /goal and /plan wake the agent; let that settle first.
      await new Promise((resolve) => setImmediate(resolve));
      return {
        kind: execution.result.kind === "success" ? "success" : "error",
        ...(execution.result.text ? { text: execution.result.text } : {}),
        running: agent.status === "running",
      };
    } finally {
      this.commandAborts.delete(sessionId);
    }
  }

  private agent(id: unknown): HostAgent {
    const sessionId = nonempty(id, "sessionId");
    const agent = this.owned.get(sessionId)?.handle.agent;
    if (
      !agent ||
      this.closing.has(sessionId) ||
      this.ctx.get("agents").get(sessionId) !== agent
    )
      throw new Error("Session is not open in this bridge");
    return agent;
  }

  private open(params: SessionOpenParams): Promise<SessionOpenResult> {
    const id =
      params.sessionId === undefined
        ? randomUUID()
        : nonempty(params.sessionId, "sessionId");
    if (params.resume && params.sessionId === undefined)
      return Promise.reject(new Error("Resume requires sessionId"));
    if (this.owned.has(id) || this.opening.has(id) || this.closing.has(id))
      return Promise.reject(
        new Error("Session already open or changing ownership"),
      );
    if (!isAbsolute(nonempty(params.cwd, "cwd")))
      return Promise.reject(new Error("cwd must be absolute"));
    if (params.model !== undefined && selection(params.model) === undefined)
      return Promise.reject(new Error("Invalid model selection"));
    const teams = this.agentTeams();
    if (params.teamMode !== undefined && !teams)
      return Promise.reject(
        new Error("Agent Teams are unavailable in this profile"),
      );
    this.roots.add(id);
    this.tracked.add(id);
    if (params.preapprovedTools?.length)
      this.preapproved.set(id, params.preapprovedTools);
    const task = this.performOpen(id, params, teams);
    this.opening.set(id, task);
    void task.then(
      () => this.opening.delete(id),
      () => {
        this.opening.delete(id);
        this.roots.delete(id);
        this.tracked.delete(id);
        this.clearRootChildren(id);
        this.clearRootJobs(id);
        this.preapproved.delete(id);
        this.lastUsage.delete(id);
        this.subagentRuns.clearRoot(id);
      },
    );
    return task;
  }

  private async performOpen(
    id: string,
    params: SessionOpenParams,
    teams: HostServices["agentTeams"],
  ): Promise<SessionOpenResult> {
    const query = this.ctx.get("sessionQuery");
    const presets = this.ctx.get("agentPresets");
    let savedPreset: string | undefined;
    let savedModel: ModelSelection | undefined;
    if (params.resume) {
      // Reading neither acquires a writer nor drives a model request.
      const observation = await query.observeSession(id, {
        projectionMode: "all",
      });
      try {
        const values = observation.projections?.values;
        savedPreset = values?.agentPreset ?? undefined;
        savedModel = values?.modelSelection?.next ?? undefined;
      } finally {
        observation[Symbol.dispose]();
      }
      if (params.preset && params.preset !== savedPreset)
        throw new Error("A resumed session must retain its recorded preset");
    }
    const preset = await presets.resolve(savedPreset ?? params.preset);
    const model =
      selection(params.model) ??
      savedModel ??
      (this.catalogDefault
        ? this.catalogDefault.model
        : (await this.catalog()).defaultModel);
    if (!model) {
      throw new Error(
        "Profile has no available model; configure a model provider in the active DSH profile",
      );
    }
    const setup = async (agentCtx: HostContext) => {
      this.subagentRuns.observeRootScope(id, agentCtx);
      this.helpers?.installModelSelection(agentCtx);
      await presets.mount(agentCtx, preset.id);
      if (params.systemPrompt) {
        const systemPrompt = agentCtx.get("systemPrompt");
        if (!systemPrompt)
          throw new Error("System prompt sections are unavailable in this profile");
        // Agent-scoped, after first-party guidance and before the persona suffix (10200).
        systemPrompt.section({ name: "paseo:system-prompt", order: 10100, text: params.systemPrompt });
      }
    };
    // The official factory owns cross-process SessionWriteLease flock arbitration.
    const handle: HostHandle = params.resume
      ? await this.ctx
          .get("agents")
          .resume({ resumeSessionId: id, agentOptions: model, setup })
      : await this.ctx.get("agents").create({
          sessionId: id,
          meta: { cwd: params.cwd, agentPreset: preset.id },
          agentOptions: model,
          setup,
        });
    try {
      if (this.stopping) throw new Error("Bridge is shutting down");
      if (params.model) handle.agent.model.select(model);
      if (params.permissionPreset)
        await this.setPermissionPreset(handle.agent, params.permissionPreset);
      if (params.teamMode !== undefined && teams)
        await teams.setEnabled(handle.agent, params.teamMode);
      this.owned.set(id, {
        handle,
        preset: preset.id,
        steerCorrelations: new Map(),
      });
      const events = await this.withEventImages(
        handle.agent.session.snapshotEvents(),
      );
      const subagents = await this.readSubagentSnapshots(id, events);
      const usage = this.readUsage(handle.agent.session);
      return {
        sessionId: id,
        cwd: handle.agent.session.header.cwd ?? params.cwd,
        model: handle.agent.model.current() ?? model,
        preset: preset.id,
        permissionPreset: this.ctx
          .get("permissionPresets")
          ?.current(handle.agent.session),
        ...(teams ? { teamMode: teams.isEnabled(handle.agent) } : {}),
        ...(usage ? { usage } : {}),
        events,
        ...(subagents.length > 0 ? { subagents } : {}),
      };
    } catch (error) {
      await handle.dispose();
      throw error;
    }
  }

  private async readSubagentSnapshots(
    rootId: string,
    rootEvents: readonly DshSessionEvent[],
  ): Promise<SubagentSessionSnapshot[]> {
    const query = this.ctx.get("sessionQuery");
    const subagents: SubagentSessionSnapshot[] = [];
    const seen = new Set<string>([rootId]);
    const collectFrom = async (
      parentSessionId: string,
      parentEvents: readonly DshSessionEvent[],
    ): Promise<void> => {
      for (const ref of discoveredChildRefs(parentEvents)) {
        if (seen.has(ref.childId)) continue;
        seen.add(ref.childId);
        let snapshot;
        try {
          snapshot = await query.readSession(ref.childId);
        } catch {
          continue;
        }
        if (
          snapshot.session.id !== ref.childId ||
          snapshot.session.origin === "side" ||
          snapshot.session.parentSession !== parentSessionId
        ) {
          continue;
        }
        const ownEvents = snapshot.events.slice(
          snapshot.inheritedEventCount ?? 0,
        );
        const meta = subagentEventMeta(
          ownEvents,
          snapshot.session.agentPreset,
          ref.label,
        );
        this.trackChildSession(
          rootId,
          ref.childId,
          parentSessionId,
          snapshot.inheritedEventCount,
        );
        this.updateChildLabel(ref.childId, {
          ...(meta.label ? { label: meta.label } : {}),
          ...(meta.agentPreset ? { agentPreset: meta.agentPreset } : {}),
        });
        const events = await this.withEventImages(ownEvents);
        subagents.push({
          sessionId: ref.childId,
          parentSessionId,
          cwd: snapshot.session.cwd ?? "",
          ...(meta.agentPreset ? { agentPreset: meta.agentPreset } : {}),
          ...(meta.label ? { label: meta.label } : {}),
          ...(meta.provider ? { provider: meta.provider } : {}),
          events,
        });
        await collectFrom(ref.childId, ownEvents);
      }
    };
    await collectFrom(rootId, rootEvents);
    return subagents;
  }

  private async setPermissionPreset(
    agent: HostAgent,
    preset: string,
  ): Promise<void> {
    const permission = this.ctx.get("permissionPresets");
    const commands = this.ctx.get("commands");
    if (!permission || !commands)
      throw new Error("Permission presets are unavailable in this profile");
    if (!permission.names.includes(preset))
      throw new Error("Unknown permission preset");

    // Use the official live /permission command, as DSH's own surfaces do. It writes session-owned
    // permission/sandbox/approval events and queues the policy-change notice;
    // the settings namespace and future-session default remain untouched.
    const execution = await commands.execute(
      agent,
      `/permission ${preset}`,
      [],
      new AbortController().signal,
    );
    if (!execution || execution.result.kind !== "success") {
      throw new Error(
        execution?.result.text ?? "Permission preset command is unavailable",
      );
    }
    if (permission.current(agent.session) !== preset)
      throw new Error("Permission preset was not applied");
  }

  private agentTeams(): HostServices["agentTeams"] {
    try {
      return this.ctx.get("agentTeams");
    } catch {
      // Profiles without the Team domain may not register the service at all.
      return undefined;
    }
  }

  private respond(params: Record<string, unknown>): void {
    const pending = this.interactions.get(
      nonempty(params.requestId, "requestId"),
    );
    if (!pending) throw new Error("Interaction is no longer pending");
    if (pending.request.kind === "approval") {
      if (params.outcome !== "allowed-once" && params.outcome !== "rejected")
        throw new Error("Invalid approval outcome");
      pending.finish(params.outcome);
      return;
    }
    if (params.outcome === "rejected") {
      pending.finish();
      return;
    }
    const questions = pending.request.questions ?? [];
    validateAnswers(questions, params.answers);
    pending.finish({ answers: params.answers });
  }

  private canStopRuntime(sessionId: string): Promise<boolean> {
    return canStopSessionRuntime({
      ctx: this.ctx,
      sessionId,
      rootAgent: this.owned.get(sessionId)?.handle.agent,
      hasBridgeActivity: () =>
        this.stopping ||
        this.opening.has(sessionId) ||
        this.closing.has(sessionId) ||
        this.commandAborts.has(sessionId) ||
        [...this.interactions.values()].some(
          (pending) => pending.request.sessionId === sessionId,
        ),
      hasActiveSubagentRuns: () => this.subagentRuns.hasActiveRuns(),
      hasActiveJobs: () => this.activeJobIds.size > 0,
    });
  }

  /**
   * Return the host client ID registered for the root session's steer message and
   * forget it, so one steer tags exactly one committed `user/message`.
   */
  private takeSteerCorrelation(
    sessionId: string,
    id: unknown,
  ): string | undefined {
    const entry = this.owned.get(sessionId);
    if (!entry || typeof id !== "string") return undefined;
    const clientMessageId = entry.steerCorrelations.get(id);
    if (clientMessageId !== undefined) entry.steerCorrelations.delete(id);
    return clientMessageId;
  }

  private close(id: string): Promise<void> {
    const previous = this.closing.get(id);
    if (previous) return previous;
    const task = (async () => {
      this.cancelJobsFlushTimer(id);
      await this.opening.get(id)?.catch(() => undefined);
      this.owned.get(id)?.steerCorrelations.clear();
      this.commandAborts.get(id)?.abort();
      for (const pending of this.interactions.values())
        if (pending.request.sessionId === id) pending.finish();
      const record = this.owned.get(id);
      if (record) await record.handle.dispose();
      this.owned.delete(id);
      this.roots.delete(id);
      this.tracked.delete(id);
      this.clearRootChildren(id);
      this.clearRootJobs(id);
      this.preapproved.delete(id);
      this.lastUsage.delete(id);
      this.subagentRuns.clearRoot(id);
    })();
    this.closing.set(id, task);
    void task.finally(() => this.closing.delete(id)).catch(() => undefined);
    return task;
  }

  shutdown(): Promise<{}> {
    this.stopping = true;
    return (this.stopTask ??= (async () => {
      for (const pending of this.interactions.values()) pending.finish();
      await Promise.allSettled(this.opening.values());
      const results = await Promise.allSettled(
        [...this.owned.keys()].map((id) => this.close(id)),
      );
      this.subagentRuns.clearAll();
      for (const timer of this.jobsFlushTimers.values()) clearTimeout(timer);
      this.jobsFlushTimers.clear();
      this.lastJobsPayload.clear();
      this.activeJobIds.clear();
      for (const dispose of this.subscriptions.splice(0)) dispose();
      if (results.some((result) => result.status === "rejected"))
        throw new Error("One or more DSH sessions failed to close");
      return {};
    })());
  }
}

function cancelledQuestion(): Error {
  // userQuestions.ask restores this native error shape before plan-mode handles
  // it. A plain Error is treated as a tool failure and calls the model again.
  return Object.assign(new Error("Question cancelled"), {
    name: "UserQuestionError",
    code: "ASK_CANCELLED",
  });
}

export function validateAnswers(
  questions: QuestionItem[],
  answers: unknown,
): asserts answers is QuestionAnswer[] {
  if (!Array.isArray(answers) || answers.length !== questions.length)
    throw new Error("Every question requires one answer");
  const seen = new Set<string>();
  for (const candidate of answers) {
    const answer = record(candidate);
    const question = questions.find((item) => item.id === answer.id);
    if (
      !question ||
      typeof answer.id !== "string" ||
      seen.has(answer.id) ||
      !Array.isArray(answer.selected) ||
      answer.selected.some(
        (label: unknown) =>
          typeof label !== "string" ||
          !question.options?.some((option) => option.label === label),
      ) ||
      new Set(answer.selected).size !== answer.selected.length ||
      (!question.multiSelect && answer.selected.length > 1) ||
      (answer.custom !== undefined && typeof answer.custom !== "string") ||
      (!answer.selected.length &&
        !(typeof answer.custom === "string" && answer.custom.trim()))
    )
      throw new Error("Invalid question answer");
    seen.add(answer.id);
  }
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function subagentEventMeta(
  events: readonly DshSessionEvent[],
  headerPreset?: string,
  fallbackLabel?: string,
): { agentPreset?: string; label?: string; provider?: string } {
  let agentPreset = headerPreset;
  let label = fallbackLabel;
  let provider: string | undefined;
  for (const event of events) {
    if (
      event.type === "agent-preset/selected" &&
      typeof event.data.agentPreset === "string" &&
      event.data.agentPreset
    ) {
      agentPreset = event.data.agentPreset;
    }
    if (event.type === "subagent/descriptor") {
      if (typeof event.data.label === "string" && event.data.label) {
        label = event.data.label;
      }
      if (typeof event.data.provider === "string" && event.data.provider) {
        provider = event.data.provider;
      }
    }
  }
  return { agentPreset, label, provider };
}

function discoveredChildRefs(
  events: readonly DshSessionEvent[],
): Array<{ childId: string; label?: string }> {
  const byId = new Map<string, { childId: string; label?: string }>();
  const externalIds = new Set<string>();
  for (const event of events) {
    if (event.type === "subagent/catalog") {
      const childId =
        typeof event.data.childId === "string" && event.data.childId.trim()
          ? event.data.childId.trim()
          : undefined;
      if (!childId) continue;
      if (event.data.mode === "external") {
        externalIds.add(childId);
        byId.delete(childId);
        continue;
      }
      const label =
        typeof event.data.label === "string" && event.data.label.trim()
          ? event.data.label.trim()
          : undefined;
      const existing = byId.get(childId);
      byId.set(childId, { childId, label: label ?? existing?.label });
      continue;
    }
    if (event.type === "tool/result") {
      const text = toolResultText(event);
      const match = /^started subagent\s+([^\s"]+)/i.exec(text.trim());
      const childId = match?.[1];
      if (childId && !externalIds.has(childId) && !byId.has(childId)) {
        byId.set(childId, { childId });
      }
    }
  }
  return [...byId.values()];
}

function toolResultText(event: DshSessionEvent): string {
  const message = record(event.data.message ?? event.data);
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const item = record(block);
      return typeof item.text === "string" ? item.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * The tool message of a `tool/result` event, when it carries content blocks.
 * Returns undefined for the legacy layout, where the payload is spread over
 * `data` instead of nested under `message`.
 */
function imageMessageOf(event: DshSessionEvent): JsonObject | undefined {
  if (isPrunedToolResult(event)) return undefined;
  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const message = (data as Record<string, unknown>).message;
  if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
  const content = (message as Record<string, unknown>).content;
  return Array.isArray(content) ? (message as JsonObject) : undefined;
}

function validateContent(value: unknown): PromptPart[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error("content must be a nonempty array");
  const parts = value.map((raw): PromptPart => {
    const part = record(raw);
    if (part.type === "text" && typeof part.text === "string")
      return { type: "text", text: part.text };
    if (part.type === "image") {
      if (typeof part.mediaType !== "string" || !IMAGE_TYPES.has(part.mediaType))
        throw new Error(`Unsupported image type: ${String(part.mediaType)}`);
      return {
        type: "image",
        mediaType: part.mediaType,
        data: nonempty(part.data, "image data"),
        ...(typeof part.name === "string" ? { name: part.name } : {}),
      };
    }
    if (part.type === "file") {
      const path = nonempty(part.path, "file path");
      if (!isAbsolute(path)) throw new Error("file path must be absolute");
      return {
        type: "file",
        path,
        ...(typeof part.name === "string" ? { name: part.name } : {}),
      };
    }
    throw new Error("Invalid prompt content");
  });
  if (!parts.some((part) => part.type !== "text" || part.text.trim()))
    throw new Error("Prompt content is empty");
  return parts;
}

function listParams(params: Record<string, unknown>): {
  cwd?: string;
  query?: string;
  limit?: number;
} {
  const result: { cwd?: string; query?: string; limit?: number } = {};
  if (params.cwd !== undefined) result.cwd = nonempty(params.cwd, "cwd");
  if (params.query !== undefined) {
    if (typeof params.query !== "string")
      throw new Error("query must be a string");
    const query = params.query.trim();
    if (query) result.query = query;
  }
  if (params.limit !== undefined) {
    if (
      typeof params.limit !== "number" ||
      !Number.isSafeInteger(params.limit) ||
      params.limit < 1
    )
      throw new Error("limit must be a positive integer");
    result.limit = params.limit;
  }
  return result;
}

function validateOpen(params: Record<string, unknown>): SessionOpenParams {
  const result: SessionOpenParams = { cwd: nonempty(params.cwd, "cwd") };
  if (params.sessionId !== undefined)
    result.sessionId = nonempty(params.sessionId, "sessionId");
  if (params.preset !== undefined)
    result.preset = nonempty(params.preset, "preset");
  if (params.permissionPreset !== undefined)
    result.permissionPreset = nonempty(
      params.permissionPreset,
      "permissionPreset",
    );
  if (params.teamMode !== undefined) {
    if (typeof params.teamMode !== "boolean")
      throw new Error("teamMode must be boolean");
    result.teamMode = params.teamMode;
  }
  if (params.resume !== undefined) {
    if (typeof params.resume !== "boolean")
      throw new Error("resume must be boolean");
    result.resume = params.resume;
  }
  if (params.model !== undefined) {
    result.model = validateModel(params.model);
  }
  if (params.systemPrompt !== undefined)
    result.systemPrompt = nonempty(params.systemPrompt, "systemPrompt");
  if (params.preapprovedTools !== undefined) {
    if (!Array.isArray(params.preapprovedTools)) throw new Error("preapprovedTools must be an array");
    result.preapprovedTools = params.preapprovedTools.map((item) => {
      const grant = record(item);
      return { server: nonempty(grant.server, "MCP server"), tool: nonempty(grant.tool, "MCP tool") };
    });
  }
  return result;
}
function validateModel(value: unknown): ModelSelection {
  const model = selection(value);
  const effort = record(value).reasoningEffort;
  if (
    !model ||
    (effort !== undefined && (typeof effort !== "string" || !effort))
  )
    throw new Error("Invalid model selection");
  return model;
}
