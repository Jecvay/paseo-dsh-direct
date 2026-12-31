import { DSH_PROVIDER_LABEL } from "../shared/provider-name.js";
import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMetric,
  type ProviderPermissionRequest,
  type ProviderPermissionResponse,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderStatus,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type {
  BridgeCatalog,
  BridgeMethods,
  BridgeUsage,
  DshSessionEvent,
  InteractionRequest,
  ModelSelection,
  QuestionAnswer,
  QuestionItem,
  SessionOpenResult,
  SubagentSessionSnapshot,
  PromptPart,
  SlashCommand,
  ToolImageOutcome,
} from "../shared/bridge-protocol.js";
import { pathToFileURL } from "node:url";
import { slashLine } from "../shared/bridge-protocol.js";
import { DEFAULT_STARTUP_TIMEOUT_SECONDS } from "../shared/startup-timeout.js";
import {
  BridgeRequestTimeoutError,
  bridgeEnv,
  describeDshLaunch,
  LIST_SESSIONS_TIMEOUT_MS,
  resolveDshLaunch,
  SESSION_COMMAND_TIMEOUT_MS,
  type BridgeMcpServer,
  type DshBridge,
  type DshLaunch,
  type SessionLaunch,
} from "./bridge-client.js";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import { resolveDshHome } from "./dsh-home.js";
import type { SessionJobsObserver } from "./background-jobs.js";
import type { DshConfigured } from "./dsh-config.js";
import { detectDshVersion } from "./dsh-version.js";
import { PLUGIN_VERSION } from "./plugin-version.js";
import { displayText, toPromptParts } from "./prompt-content.js";
import { StreamCoalescer, type StreamCoalesceConfig } from "./stream-coalescer.js";
import { TimelineProjector } from "./timeline.js";
import { classifyTurnEnd, type TurnTerminal } from "./turn-end.js";
import { turnMetrics, sessionMetrics } from "./turn-metrics.js";
import { objectValue } from "./values.js";
import { matchVersionLine, versionWarningMessage } from "./version-line.js";

const CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.configure",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.subsession",
  "permission",
  "permission.tool_policy",
  "timeline.plugin",
] as const;
const PERMISSION_PRESET_SETTING = "permissionPreset";
const PLAN_MODE_SETTING = "planMode";
const TEAM_MODE_SETTING = "teamMode";
const SESSION_SETTING_KEYS: ReadonlySet<string> = new Set([
  PERMISSION_PRESET_SETTING,
  PLAN_MODE_SETTING,
  TEAM_MODE_SETTING,
]);
// Leave room for the host's ten-second safety-query deadline and IPC overhead.
const RUNTIME_SAFETY_TIMEOUT_MS = 5_000;
/** Let short commands finish on the existing path before acknowledging a turn. */
const COMMAND_ACK_GRACE_MS = 2_000;
/** Stop a timed-out DSH command without holding up the failed turn. */
const COMMAND_CANCEL_TIMEOUT_MS = 5_000;

type DetectVersion = (
  executable: string,
  options?: { args?: readonly string[]; env?: Readonly<Record<string, string | undefined>> },
) => Promise<string>;

interface DshProviderOptions {
  createBridge(launch?: SessionLaunch, discovery?: boolean): Promise<DshBridge>;
  catalogRevision?: () => number;
  /** Share the daemon-resolved launch with settings RPCs targeting the same provider. */
  observeLaunch?(launch: SessionLaunch["providerLaunch"]): void;
  /**
   * The environment and settings-screen choices, read on every call so a changed
   * setting applies to new sessions. The executable outranks the `launch` Paseo
   * resolves; `status()`, the catalog cache key and `createBridge` use the same values.
   */
  configured?: (launch?: SessionLaunch) => Promise<DshConfigured> | DshConfigured;
  /** The command registered with Paseo; defaults to `dsh` (see `defaultDshCommand`). */
  command?: string;
  /** Detects the local dsh version for the startup compatibility check; defaults to spawning `<exe> --version`. */
  detectDshVersion?: DetectVersion;
  /** Overrides for the streamed-update coalescer; tests inject a fake clock and short window. */
  streamCoalesce?: StreamCoalesceConfig;
  /** Observes live session bridges and their DSH background jobs for plugin UI subscriptions. */
  jobsObserver?: SessionJobsObserver;
}

/** A prompt or command RPC in flight; it owns any turn DSH starts before the RPC returns. */
interface DispatchBase {
  clientMessageId: string;
  sawRunning: boolean;
  /** A terminal DSH reported before the RPC returned, with metrics measured when it happened. */
  deferred: TerminalReport | null;
}

interface PromptDispatch extends DispatchBase {
  kind: "prompt";
}

interface CommandDispatch extends DispatchBase {
  kind: "command";
  /** Turn id reported to Paseo if the pending command is acknowledged early. */
  commandTurnId: string;
  /** True once Paseo was told a pending command is an active turn. */
  acknowledged: boolean;
  /** Any real DSH turn signal (`turn/start`, `turn/end`, or `running`) was observed. */
  observedTurn: boolean;
  /** Promotes a still-pending command into an active turn after the grace window. */
  ackTimer: ReturnType<typeof setTimeout> | null;
}

type Dispatch = PromptDispatch | CommandDispatch;

/** A finished turn, measured at the moment DSH reported its end. */
interface TerminalReport extends TurnTerminal {
  metrics?: readonly ProviderMetric[];
}

/** Clock, model and starting usage for one root turn's footer. */
interface TurnMeasurement {
  startedAt: number;
  usageAtStart?: BridgeUsage;
  /** The session had no usable token baseline when this turn began. */
  baselinePending: boolean;
  model?: string;
}

interface PendingSubagentCall {
  callId: string;
  subAgentType?: string;
  description?: string;
  childSessionId?: string;
}

interface ChildSessionState {
  nativeId: string;
  parentNativeId: string;
  parentPaseoId: string;
  cwd: string;
  agentPreset?: string;
  subAgentType?: string;
  label?: string;
  description?: string;
  provider?: string;
  toolCallId?: string;
  projector: TimelineProjector;
  activeTurnId: string | null;
  admitted: boolean;
  opened: boolean;
  pendingEvents: ProviderEvent[];
}

interface SessionState {
  paseoId: string;
  nativeId: string;
  config: ProviderSessionConfig;
  open: SessionOpenResult;
  bridge: DshBridge;
  releaseBridgeListeners: Array<() => void>;
  projector: TimelineProjector;
  coalescer: StreamCoalescer;
  subsessionsEnabled: boolean;
  pluginCardsEnabled: boolean;
  children: Map<string, ChildSessionState>;
  pendingSubagentCalls: Map<string, PendingSubagentCall[]>;
  activeTurnId: string | null;
  cancelRequest: Promise<BridgeMethods["session.cancel"]["result"]> | null;
  dispatch: Dispatch | null;
  /** Latest cumulative token usage reported by the bridge. */
  lastUsage?: BridgeUsage;
  /** False until a resumed session reports its first whole-session total. */
  usageBaselineKnown: boolean;
  /** Completed root turns, including turns already in the native history. */
  turnsCompleted: number;
  /** Set while a root turn runs; cleared when it ends. */
  turnMeasurement?: TurnMeasurement;
  /** The last `session.metrics` list sent, so an unchanged report stays quiet. */
  lastSessionMetrics?: string;
  metricsEnabled: boolean;
  commands: SlashCommand[];
  /** DSH plan mode, from the latest `plan/mode` event. */
  planMode: boolean;
  /** DSH Agent Teams mode, from the latest `team/mode` event or open result. */
  teamMode: boolean;
  pendingInteractions: Map<string, InteractionRequest>;
  lane: Promise<void>;
  /** Includes admitted input still waiting for its dispatch microtask or lane. */
  pendingOperations: number;
  /** Reject a safety snapshot if any input or native activity happened meanwhile. */
  activityRevision: number;
  ready: boolean;
  closed: boolean;
}

export function createDshProvider(options: DshProviderOptions): ProviderRegistration {
  const readConfigured = options.configured;
  return {
    id: "dsh-pi",
    label: DSH_PROVIDER_LABEL,
    description: "Direct connection to the local DeepSeek Harness (dsh)",
    icon: "dsh.svg",
    getCatalogCacheKey: async (request) => {
      options.observeLaunch?.(request.launch);
      const configured = (await readConfigured?.(request.launch ? { providerLaunch: request.launch } : undefined)) ?? {};
      const launch = describeDshLaunch(resolveDshLaunch(configured.executable, request.launch));
      const scope = request.scope === "workspace" ? request.cwd : "global";
      const profileEnv = bridgeEnv(request.launch ? { providerLaunch: request.launch } : {});
      // The same default profile name in two DSH homes holds different catalogs.
      return JSON.stringify([
        "dsh-pi", scope, launch, configured.profile ?? DEFAULT_PROFILE, resolveDshHome(profileEnv), options.catalogRevision?.() ?? 0,
      ]);
    },
    command: [options.command ?? "dsh"],
    async status(request) {
      options.observeLaunch?.(request?.launch);
      const configured = (await readConfigured?.(request?.launch ? { providerLaunch: request.launch } : undefined)) ?? {};
      return dshStatus(
        resolveDshLaunch(configured.executable, request?.launch),
        request?.launch?.env,
        options.detectDshVersion ?? detectDshVersion,
        configured.startupTimeoutMs,
      );
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const providerLaunch = request.launch;
      options.observeLaunch?.(providerLaunch);
      const resolveLaunch = (launch?: SessionLaunch) => providerLaunch ? { ...launch, providerLaunch } : launch;
      const createBridge = (launch?: SessionLaunch) => options.createBridge(resolveLaunch(launch));
      const openDiscovery = () => options.createBridge(resolveLaunch(), true);
      const initialRevision = options.catalogRevision?.() ?? 0;
      const bridge = await openDiscovery();
      const supported = CAPABILITIES.filter(
        (capability) =>
          capability !== "permission" ||
          bridge.initialized.capabilities.approvals ||
          bridge.initialized.capabilities.questions,
      );
      return createConnection(
        bridge,
        createBridge,
        negotiateProviderCapabilities(request.capabilities, supported),
        options.detectDshVersion ?? detectDshVersion,
        providerLaunch?.env,
        options.streamCoalesce ?? {},
        options.jobsObserver,
        readConfigured
          ? () => readConfigured(providerLaunch ? { providerLaunch } : undefined)
          : undefined,
        options.catalogRevision ? { read: options.catalogRevision, initial: initialRevision, open: openDiscovery } : undefined,
      );
    },
  };
}

/**
 * Availability of the local dsh for Paseo provider listings. A dsh that
 * does not answer `--version` is unavailable; a version outside the plugin's
 * major.minor line stays available with the same warning the session timeline
 * shows, since only DSH's own handshake can reject a session. The report also
 * names the effective bridge startup timeout, so a saved value can be checked
 * without waiting for a slow launch.
 */
async function dshStatus(
  launch: DshLaunch,
  env: Readonly<Record<string, string>> | undefined,
  detectVersion: DetectVersion,
  startupTimeoutMs: number | undefined,
): Promise<ProviderStatus> {
  const timeoutLine = startupTimeoutDiagnostic(startupTimeoutMs);
  const dshVersion = await detectVersion(launch.command, { args: launch.args, ...(env ? { env } : {}) }).catch(() => "");
  if (!dshVersion) {
    return {
      available: false,
      diagnostic:
        `Could not run "${describeDshLaunch(launch)} --version". Install dsh, ` +
        `set agents.providers.dsh-pi.command in Paseo config, set the executable in the DeepSeek Harness plugin settings, or set PASEO_DSH_EXECUTABLE, ` +
        `then restart the Paseo daemon.` +
        `\n  ${timeoutLine}`,
    };
  }
  const match = matchVersionLine(PLUGIN_VERSION, dshVersion);
  if (match === "match") return { available: true, diagnostic: timeoutLine };
  return { available: true, diagnostic: `${versionWarningMessage(match, PLUGIN_VERSION, dshVersion)}\n${timeoutLine}` };
}

/** One diagnostic-report line for the wait actually used: the default or the saved setting. */
function startupTimeoutDiagnostic(timeoutMs: number | undefined): string {
  const seconds = (timeoutMs ?? DEFAULT_STARTUP_TIMEOUT_SECONDS * 1000) / 1000;
  return `Bridge startup timeout: ${seconds}s (${timeoutMs === undefined ? "default" : "plugin setting"})`;
}

function createConnection(
  discoveryBridge: DshBridge,
  createBridge: (launch?: SessionLaunch) => Promise<DshBridge>,
  capabilities: readonly string[],
  detectVersion: DetectVersion,
  launchEnv: Readonly<Record<string, string>> | undefined,
  streamCoalesce: StreamCoalesceConfig = {},
  jobsObserver?: SessionJobsObserver,
  configured?: () => Promise<DshConfigured> | DshConfigured,
  catalogRevision?: { read(): number; initial: number; open(): Promise<DshBridge> },
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, SessionState>();
  const pendingStarts = new Set<Promise<void>>();
  /** Every bridge this connection created, whether or not it reached `sessions`. */
  const trackedBridges = new Set<DshBridge>();
  const bridgeClosures = new WeakMap<DshBridge, Promise<void>>();
  const cleanupErrors: unknown[] = [];
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const closeBridge = (bridge: DshBridge): Promise<void> => {
    let closing = bridgeClosures.get(bridge);
    if (!closing) {
      closing = Promise.resolve()
        .then(() => bridge.close())
        .catch((error) => {
          cleanupErrors.push(error);
          throw error;
        })
        .finally(() => trackedBridges.delete(bridge));
      bridgeClosures.set(bridge, closing);
    }
    return closing;
  };
  let catalogSnapshot = {
    revision: catalogRevision?.initial ?? 0,
    result: Promise.resolve(discoveryBridge.initialized.catalog),
  };
  const readCatalog = (): Promise<BridgeCatalog> => {
    if (!catalogRevision) return catalogSnapshot.result;
    const revision = catalogRevision.read();
    if (catalogSnapshot.revision === revision) return catalogSnapshot.result;
    const result = catalogRevision.open().then(async (bridge) => {
      try {
        return bridge.initialized.catalog;
      } finally {
        await closeBridge(bridge);
      }
    }).catch((error) => {
      if (catalogSnapshot.result === result) catalogSnapshot.revision = -1;
      throw error;
    });
    catalogSnapshot = { revision, result };
    return result;
  };
  const emit = (event: ProviderEvent) => {
    if (closed) return;
    for (const listener of listeners) listener(event);
  };

  const connection: ProviderConnection = {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      validateAdmission(input, sessions, capabilities);
      const operationSession = input.type !== "session.can_stop_runtime" && "sessionId" in input
        ? sessions.get(input.sessionId)
        : undefined;
      if (operationSession) {
        operationSession.pendingOperations += 1;
        operationSession.activityRevision += 1;
      }
      const pending = Promise.resolve().then(async () => {
        if (closed) return;
        await dispatch(input, {
          discoveryBridge, readCatalog, createBridge, sessions, emit, capabilities, detectVersion, launchEnv,
          trackedBridges, closeBridge,
          isClosed: () => closed, streamCoalesce, jobsObserver, configured,
        });
      }).catch((error) => failInput(input, error, emit)).finally(() => {
        if (operationSession) operationSession.pendingOperations -= 1;
      });
      if (input.type === "session.open" || input.type === "catalog") {
        pendingStarts.add(pending);
        void pending.then(() => pendingStarts.delete(pending));
      }
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      const bridges = new Set([discoveryBridge, ...trackedBridges]);
      for (const session of sessions.values()) {
        clearCommandAck(session.dispatch);
        session.closed = true;
        jobsObserver?.onSessionClosed(session.paseoId);
        session.releaseBridgeListeners.forEach((release) => release());
        session.coalescer.dispose();
      }
      sessions.clear();
      listeners.clear();
      closePromise = (async () => {
        await Promise.allSettled([
          ...Array.from(bridges, closeBridge),
          ...pendingStarts,
        ]);
        if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "Could not close DSH bridges");
      })();
      return closePromise;
    },
  };
  return connection;
}

function listenToSessionBridge(
  session: SessionState,
  emit: (event: ProviderEvent) => void,
  closeBridge: (bridge: DshBridge) => Promise<void>,
  jobsObserver?: SessionJobsObserver,
): Array<() => void> {
  const isCurrentSession = (nativeId: string) =>
    !session.closed && nativeId === session.nativeId;

  return [
    session.bridge.on("session.child", (info) => {
      if (session.closed) return;
      if (
        info.parentSessionId !== session.nativeId &&
        !session.children.has(info.parentSessionId)
      ) {
        return;
      }
      session.activityRevision += 1;
      ensureChildSession(session, info);
    }),
    session.bridge.on("session.mcp_tool", ({ sessionId, callId, name, mcp }) => {
      if (session.closed) return;
      const child = session.children.get(sessionId);
      const projector = isCurrentSession(sessionId) ? session.projector : child?.projector;
      const event = projector?.confirmMcpTool(callId, name, mcp);
      if (!event) return;
      if (child) emitChildEvent(session, child, event, emit);
      else emit(event);
    }),
    session.bridge.on("session.event", ({ sessionId, event, images, clientMessageId: steerClientMessageId }) => {
      if (isCurrentSession(sessionId)) {
        session.activityRevision += 1;
        session.coalescer.flush(session.nativeId);
        if (event.type === "subagent/catalog") {
          handleSubagentCatalogEvent(session, session.nativeId, event, emit);
          return;
        }
        // The prompt path emits its own bubble with the clientMessageId.
        if (event.type === "user/message" && session.dispatch?.kind === "prompt") return;
        if (event.type === "turn/start") {
          if (session.dispatch?.kind === "command") session.dispatch.observedTurn = true;
          // Start measuring at DSH's own timestamp. A prompt may still be in
          // flight, so this runs before Paseo's turn exists.
          if (!session.turnMeasurement) {
            beginTurnMeasurement(session, eventTime(event.time));
          }
          // A turn nobody dispatched from Paseo: a /goal continuation or a queued
          // follow-up that DSH drains without going idle.
          if (!session.activeTurnId && (!session.dispatch || isAcknowledgedCommand(session.dispatch))) {
            startTurn(session, `dsh-auto-${randomUUID()}`, emit);
          }
          return;
        }
        if (event.type === "turn/end") {
          if (session.dispatch?.kind === "command") session.dispatch.observedTurn = true;
          const terminal = classifyTurnEnd(event.data);
          // Failures reach Paseo through session.turn; other abnormal ends become notices.
          if (terminal.state !== "failed") {
            for (const projected of session.projector.projectEvent(event)) {
              observeProjectedSubagentCalls(session, session.nativeId, projected, emit);
              emit(projected);
            }
          }
          flushWaitingChildren(session, session.nativeId, emit);
          const report = terminalReport(session, terminal, eventTime(event.time));
          // DSH can finish before the prompt or command RPC returns.
          if (!session.activeTurnId && session.dispatch && !isAcknowledgedCommand(session.dispatch)) {
            session.dispatch.deferred = report;
            // Metrics are settled; do not let a failed RPC leak this clock into
            // the next turn.
            session.turnMeasurement = undefined;
          } else finishTurn(session, report, emit);
          return;
        }
        if (event.type === "plan/mode" && typeof event.data.active === "boolean") {
          if (session.planMode !== event.data.active) {
            session.planMode = event.data.active;
            emitConfig(session, emit);
          }
        }
        if (event.type === "permission/preset" && typeof event.data.preset === "string") {
          // Covers /permission and any other DSH-side preset change.
          if (session.open.permissionPreset !== event.data.preset) {
            session.open = { ...session.open, permissionPreset: event.data.preset };
            emitConfig(session, emit);
          }
        }
        if (event.type === "team/mode" && typeof event.data.enabled === "boolean") {
          // Covers the Paseo toggle and any DSH-side Team selection change.
          if (session.teamMode !== event.data.enabled) {
            session.teamMode = event.data.enabled;
            emitConfig(session, emit);
          }
        }
        const clientMessageId =
          event.type === "command/run" && session.dispatch?.kind === "command"
            ? session.dispatch.clientMessageId
            : steerClientMessageId;
        for (const projected of session.projector.projectEvent(event, { clientMessageId })) {
          observeProjectedSubagentCalls(session, session.nativeId, projected, emit);
          emit(projected);
        }
        for (const image of toolImageMessages(session.paseoId, event, images ?? [])) emit(image);
        return;
      }

      const child = !session.closed ? session.children.get(sessionId) : undefined;
      if (!child) return;
      session.activityRevision += 1;
      session.coalescer.flush(child.nativeId);
      if (
        event.type === "agent-preset/selected" &&
        typeof event.data.agentPreset === "string" &&
        event.data.agentPreset
      ) {
        child.agentPreset = event.data.agentPreset;
        return;
      }
      if (event.type === "subagent/descriptor") {
        if (typeof event.data.label === "string" && event.data.label) {
          child.label = event.data.label;
        }
        if (typeof event.data.provider === "string" && event.data.provider) {
          child.provider = event.data.provider;
        }
        return;
      }
      if (event.type === "subagent/catalog") {
        handleSubagentCatalogEvent(session, child.nativeId, event, emit);
        return;
      }
      if (event.type === "turn/start") {
        ensureChildOpened(session, child, emit);
        if (!child.activeTurnId) {
          child.activeTurnId = `dsh-subagent-${randomUUID()}`;
          emitChildEvent(
            session,
            child,
            {
              type: "session.turn",
              sessionId: child.nativeId,
              turnId: child.activeTurnId,
              state: "started",
            },
            emit,
          );
        }
        return;
      }
      if (event.type === "turn/end") {
        ensureChildOpened(session, child, emit);
        const terminal = classifyTurnEnd(event.data);
        const projected =
          terminal.state === "failed"
            ? child.projector.failRunningTools(terminal.error?.message ?? "DSH subagent turn failed")
            : child.projector.projectEvent(event);
        for (const item of projected) {
          observeProjectedSubagentCalls(session, child.nativeId, item, emit);
          emitChildEvent(session, child, item, emit);
        }
        flushWaitingChildren(session, child.nativeId, emit);
        finishChildTurn(session, child, terminal, emit, `turn:${child.nativeId}:${event.seq}`);
        return;
      }
      const projected = child.projector.projectEvent(event);
      const imageEvents = toolImageMessages(child.nativeId, event, images ?? []);
      if (projected.length > 0 || imageEvents.length > 0) {
        ensureChildOpened(session, child, emit);
      }
      for (const item of projected) {
        observeProjectedSubagentCalls(session, child.nativeId, item, emit);
        emitChildEvent(session, child, item, emit);
      }
      for (const image of imageEvents) emitChildEvent(session, child, image, emit);
    }),
    session.bridge.on("session.stream", ({ sessionId, frame }) => {
      if (isCurrentSession(sessionId)) {
        session.activityRevision += 1;
        for (const projected of session.projector.projectStream(frame, { deferToolDetail: true })) {
          session.coalescer.enqueue(session.nativeId, projected);
        }
        if (frame.type === "end") session.coalescer.flush(session.nativeId);
        return;
      }      const child = !session.closed ? session.children.get(sessionId) : undefined;
      if (!child) return;
      session.activityRevision += 1;
      const projected = child.projector.projectStream(frame, { deferToolDetail: true });
      if (projected.length > 0) ensureChildOpened(session, child, emit);
      if (!session.subsessionsEnabled) return;
      for (const item of projected) {
        session.coalescer.enqueue(child.nativeId, item);
      }
      if (frame.type === "end") session.coalescer.flush(child.nativeId);
    }),
    session.bridge.on("session.status", ({ sessionId, status }) => {
      if (isCurrentSession(sessionId)) {
        session.activityRevision += 1;
        if (status === "running") {
          if (session.dispatch) {
            session.dispatch.sawRunning = true;
            if (session.dispatch.kind === "command") session.dispatch.observedTurn = true;
          }
          return;
        }
        session.coalescer.flush(session.nativeId);
        const terminal: TurnTerminal = { state: session.cancelRequest ? "canceled" : "completed" };
        const report = terminalReport(session, terminal, Date.now());
        if (session.activeTurnId) {
          // `/compact` runs maintenance while the public agent status stays idle;
          // an idle notification alone must not end its synthetic command turn.
          if (isSyntheticCommandTurn(session)) return;
          finishTurn(session, report, emit);
        } else if (
          session.dispatch &&
          !isAcknowledgedCommand(session.dispatch) &&
          session.dispatch.sawRunning &&
          !session.dispatch.deferred
        ) {
          session.dispatch.deferred = report;
          // Settled at idle; never let an aborted RPC leak this clock forward.
          session.turnMeasurement = undefined;
        }
        return;
      }
      const child = !session.closed ? session.children.get(sessionId) : undefined;
      if (!child) return;
      session.activityRevision += 1;
      if (status === "running") return;
      session.coalescer.flush(child.nativeId);
      if (child.activeTurnId) {
        finishChildTurn(
          session,
          child,
          { state: session.cancelRequest ? "canceled" : "completed" },
          emit,
        );
      }
    }),
    session.bridge.on("session.usage", ({ sessionId, usage }) => {
      if (!isCurrentSession(sessionId)) return;
      session.activityRevision += 1;
      // A context-only reading says nothing about the token baseline. Merge so a
      // later partial reading cannot erase the token totals a turn started from.
      session.lastUsage = usage.replacePrevious ? usage : { ...session.lastUsage, ...usage };
      if (usage.replacePrevious && !hasTokenTotals(usage)) {
        session.usageBaselineKnown = false;
        if (session.turnMeasurement) session.turnMeasurement.baselinePending = true;
      } else if (!session.usageBaselineKnown && hasTokenTotals(usage)) {
        // A resumed session opened without a token snapshot. This turn keeps no
        // token row (its start is unknown); later turns start from this total.
        session.usageBaselineKnown = true;
      }
      emit({
        type: "session.usage",
        sessionId: session.paseoId,
        ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
        usage: paseoUsage(session.lastUsage),
      });
      emitSessionMetrics(session, emit);
    }),
    session.bridge.on("interaction.request", (interaction) => {
      if (!isCurrentSession(interaction.sessionId)) return;
      session.activityRevision += 1;
      session.coalescer.flush(session.nativeId);
      session.pendingInteractions.set(interaction.requestId, interaction);
      emit({
        type: "session.permission",
        sessionId: session.paseoId,
        request: permissionRequest(interaction),
      });
    }),
    session.bridge.on("interaction.closed", ({ requestId, sessionId }) => {
      if (!isCurrentSession(sessionId) || !session.pendingInteractions.delete(requestId)) return;
      session.activityRevision += 1;
      emit({
        type: "session.permission_resolved",
        sessionId: session.paseoId,
        permissionId: requestId,
      });
    }),
    session.bridge.on("session.jobs", ({ sessionId, jobs }) => {
      if (!isCurrentSession(sessionId)) return;
      jobsObserver?.onSessionJobs(session.paseoId, jobs);
    }),
    session.bridge.onFailure((error) => failSession(session, error, emit, closeBridge, jobsObserver)),
  ];
}

function failSession(
  session: SessionState,
  error: Error,
  emit: (event: ProviderEvent) => void,
  closeBridge: (bridge: DshBridge) => Promise<void>,
  jobsObserver?: SessionJobsObserver,
): void {
  if (session.closed) return;
  clearCommandAck(session.dispatch);
  session.closed = true;
  jobsObserver?.onSessionClosed(session.paseoId);
  session.releaseBridgeListeners.forEach((release) => release());
  flushAndDisposeSessionCoalescer(session);
  for (const permissionId of session.pendingInteractions.keys()) {
    emit({ type: "session.permission_resolved", sessionId: session.paseoId, permissionId });
  }
  session.pendingInteractions.clear();
  for (const child of session.children.values()) {
    if (!child.opened || !session.subsessionsEnabled) continue;
    for (const projected of child.projector.failRunningTools(error.message)) emit(projected);
    if (child.activeTurnId) {
      emit({
        type: "session.turn",
        sessionId: child.nativeId,
        turnId: child.activeTurnId,
        state: "failed",
        error: { message: error.message },
      });
      child.activeTurnId = null;
    }
    emit({
      type: "session.runtime_failed",
      sessionId: child.nativeId,
      error: { message: error.message },
    });
  }
  for (const projected of session.projector.failRunningTools(error.message)) emit(projected);
  if (session.activeTurnId) {
    emit({
      type: "session.turn",
      sessionId: session.paseoId,
      turnId: session.activeTurnId,
      state: "failed",
      error: { message: error.message },
    });
    session.activeTurnId = null;
  }
  session.turnMeasurement = undefined;
  emit({
    type: "session.runtime_failed",
    sessionId: session.paseoId,
    error: { message: error.message },
  });
  void closeBridge(session.bridge).catch(() => undefined);
}

interface DispatchState {
  discoveryBridge: DshBridge;
  readCatalog(): Promise<BridgeCatalog>;
  createBridge: (launch?: SessionLaunch) => Promise<DshBridge>;
  sessions: Map<string, SessionState>;
  emit(event: ProviderEvent): void;
  capabilities: readonly string[];
  detectVersion: DetectVersion;
  launchEnv: Readonly<Record<string, string>> | undefined;
  /** Every bridge this connection created, so close() never depends on the session map. */
  trackedBridges: Set<DshBridge>;
  closeBridge(bridge: DshBridge): Promise<void>;
  isClosed(): boolean;
  streamCoalesce: StreamCoalesceConfig;
  jobsObserver?: SessionJobsObserver;
  configured?: () => Promise<DshConfigured> | DshConfigured;
}

async function dispatch(input: ProviderInput, state: DispatchState): Promise<void> {
  switch (input.type) {
    case "catalog":
      state.emit({
        type: "catalog",
        requestId: input.requestId,
        catalog: catalog(await state.readCatalog()),
      });
      return;
    case "sessions":
      await listSessions(input, state);
      return;
    case "session.open":
      await openSession(input, state);
      return;
    case "session.prompt":
      await enqueue(requireSession(state.sessions, input.sessionId), () => promptSession(input, state));
      return;
    case "session.interrupt":
      await interruptSession(input, state);
      return;
    case "session.permission":
      await respondToPermission(input, state);
      return;
    case "session.configure":
      await enqueue(requireSession(state.sessions, input.sessionId), () => configureSession(input, state));
      return;
    case "session.can_stop_runtime":
      await canStopRuntime(input, state);
      return;
    case "session.close":
      await closeSession(input, state);
      return;
    case "session.archive":
    case "session.unarchive":
    case "session.revert":
      state.emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: `${input.type} is not supported` },
      });
  }
}

async function listSessions(
  input: Extract<ProviderInput, { type: "sessions" }>,
  state: DispatchState,
): Promise<void> {
  const query = input.query?.trim().toLowerCase();
  // Filtering and truncation run in the bridge so title folds only cover the
  // rows Paseo will actually show; the local filters stay as a second net.
  const result = await state.discoveryBridge.request(
    "session.list",
    {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(query ? { query } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    },
    LIST_SESSIONS_TIMEOUT_MS,
  );
  const rows = result.sessions
    .filter((session): session is typeof session & { cwd: string } => Boolean(session.cwd))
    .filter((session) => !input.cwd || session.cwd === input.cwd)
    .filter(
      (session) =>
        !query || session.title?.toLowerCase().includes(query) || session.id.toLowerCase().includes(query),
    )
    .sort((left, right) => right.createdAt - left.createdAt);
  const sessions = (input.limit === undefined ? rows : rows.slice(0, input.limit))
    .map((session) => ({
      persistence: persistence(session.id),
      cwd: session.cwd ?? "",
      title: session.title,
      description: session.agentPreset ? `preset: ${session.agentPreset}` : undefined,
      updatedAt: timestamp(session.createdAt),
    }));
  state.emit({ type: "sessions", requestId: input.requestId, sessions });
}

async function openSession(
  input: Extract<ProviderInput, { type: "session.open" }>,
  state: DispatchState,
): Promise<void> {
  validateSessionConfig(input.config);
  const nativeId = persistenceId(input.persistence);
  // A session whose bridge failed stays registered so the host can still ask
  // whether its runtime may stop; a retry replaces it.
  const previous = state.sessions.get(input.sessionId);
  if (previous) {
    // Admission ran before this operation's microtask; a concurrent open may have
    // registered a live session since then.
    if (!previous.closed) throw new Error(`Session already exists: ${input.sessionId}`);
    await retireClosedSession(previous, state);
  }
  const bridge = await state.createBridge({
    env: input.config.env,
    ephemeral: !input.config.persist,
    mcpServers: bridgeMcpServers(input.config.mcpServers),
  });
  state.trackedBridges.add(bridge);
  let session: SessionState | undefined;
  const discardSession = (target: SessionState): void => {
    target.closed = true;
    if (state.sessions.get(target.paseoId) !== target) return;
    state.sessions.delete(target.paseoId);
    state.jobsObserver?.onSessionClosed(target.paseoId);
    target.releaseBridgeListeners.forEach((release) => release());
    target.coalescer.dispose();
  };
  try {
    if (state.isClosed()) return;
    // Resume from DSH's durable model and preset. Paseo fills catalog defaults into
    // open config, so forwarding them would accidentally overwrite native history.
    const selection = nativeId
      ? undefined
      : selectModel(bridge.initialized.catalog, input.config.model, input.config.thinkingOption);
    const openSettings = sessionSettings(input.config);
    const permissionPreset = nativeId
      ? undefined
      : openPermissionPreset(input.config, bridge.initialized.catalog);
    const teamModeSupported = bridge.initialized.capabilities.teamMode === true;
    // New sessions take an explicit selection, then the host default; resumed
    // sessions keep their persisted native selection instead of forwarding a stored value.
    let teamMode: boolean | undefined;
    if (teamModeSupported && !nativeId) {
      const explicit = openSettings[TEAM_MODE_SETTING];
      teamMode = typeof explicit === "boolean"
        ? explicit
        : (await state.configured?.())?.agentTeamsDefault;
    }
    const opened = await bridge.request("session.open", {
      ...(nativeId ? { sessionId: nativeId, resume: true } : {}),
      cwd: input.config.cwd,
      ...(selection ? { model: selection } : {}),
      ...(!nativeId && input.config.mode ? { preset: input.config.mode } : {}),
      ...(permissionPreset ? { permissionPreset } : {}),
      ...(teamMode !== undefined ? { teamMode } : {}),
      ...(input.config.systemPrompt?.trim() ? { systemPrompt: input.config.systemPrompt } : {}),
      ...(input.config.toolPolicy
        ? { preapprovedTools: preapprovedTools(input.config) }
        : {}),
    });
    if (state.isClosed()) return;
    const title = nativeId ? undefined : input.config.title?.trim();
    const [commands] = await Promise.all([
      fetchCommands(bridge, opened.sessionId),
      title ? bridge.request("session.rename", { sessionId: opened.sessionId, title }) : undefined,
    ]);
    if (state.isClosed()) return;
    const pluginCardsEnabled = state.capabilities.includes("timeline.plugin");
    const subsessionsEnabled = state.capabilities.includes("session.subsession");
    const turns = countCompletedTurns(opened.events);
    session = {
      paseoId: input.sessionId,
      nativeId: opened.sessionId,
      config: { ...input.config, thinkingOption: opened.model?.reasoningEffort },
      open: opened,
      bridge,
      releaseBridgeListeners: [],
      projector: new TimelineProjector(input.sessionId, pluginCardsEnabled),
      coalescer: createSessionCoalescer(() => session!, state.emit, state.streamCoalesce),
      subsessionsEnabled,
      pluginCardsEnabled,
      children: new Map(),
      pendingSubagentCalls: new Map(),
      activeTurnId: null,
      cancelRequest: null,
      dispatch: null,
      lastUsage: opened.usage,
      usageBaselineKnown: Boolean(opened.usage && hasTokenTotals(opened.usage)) || !nativeId,
      turnsCompleted: turns,
      metricsEnabled: state.capabilities.includes("session.metrics"),
      commands,
      planMode: latestPlanMode(opened.events),
      teamMode: opened.teamMode ?? latestTeamMode(opened.events),
      pendingInteractions: new Map(),
      lane: Promise.resolve(),
      pendingOperations: 0,
      activityRevision: 0,
      ready: false,
      closed: false,
    };
    // Two opens admitted before either registered can reach this point; the
    // loser must fail here so its bridge is closed by the catch below.
    if (state.sessions.has(input.sessionId)) {
      throw new Error(`Session already exists: ${input.sessionId}`);
    }
    state.sessions.set(input.sessionId, session);
    session.releaseBridgeListeners = listenToSessionBridge(
      session, state.emit, state.closeBridge, state.jobsObserver,
    );
    const agentId = trimmedEnvValue(input.config.env?.PASEO_AGENT_ID);
    const workspaceId = trimmedEnvValue(input.config.env?.PASEO_WORKSPACE_ID);
    if (agentId && !session.closed) {
      state.jobsObserver?.onSessionOpened({
        runtimeId: session.paseoId,
        agentId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        nativeSessionId: session.nativeId,
        bridge,
      });
    }
    if (!nativeId && openSettings[PLAN_MODE_SETTING] === true && hasPlanCommand(session)) {
      await setPlanMode(session, true);
    }
  } catch (error) {
    if (session) discardSession(session);
    await state.closeBridge(bridge);
    throw error;
  } finally {
    if (state.isClosed()) {
      if (session) discardSession(session);
      await state.closeBridge(bridge);
    }
  }
  if (state.isClosed() || session.closed || state.sessions.get(input.sessionId) !== session) return;
  state.emit({
    type: "session.opened",
    requestId: input.requestId,
    sessionId: input.sessionId,
    capabilities: state.capabilities,
    restoration: "core",
    // A non-persistent session lives in the bridge's temporary store.
    ...(input.config.persist ? { persistence: persistence(session.nativeId) } : {}),
    cwd: session.open.cwd,
  });
  emitConfig(session, state.emit);
  emitCommands(session, state.emit);
  if (input.history === "replay") {
    for (const event of session.open.events) {
      if (event.type === "subagent/catalog") {
        recordSubagentCatalogMeta(session, session.nativeId, event);
        continue;
      }
      for (const projected of session.projector.projectEvent(event)) {
        observeProjectedSubagentCalls(session, session.nativeId, projected);
        state.emit(projected);
      }
      for (const image of toolImageMessages(session.paseoId, event, event.images ?? [])) {
        state.emit(image);
      }
    }
  } else {
    session.projector.seed(session.open.events);
    for (const event of session.open.events) {
      if (event.type === "subagent/catalog") {
        recordSubagentCatalogMeta(session, session.nativeId, event);
      }
    }
  }
  for (const subagent of session.open.subagents ?? []) {
    replayOrSeedSubagent(session, subagent, input.history === "replay", state.emit);
  }
  await warnOnDshVersionMismatch(session, state);
  if (state.isClosed() || session.closed) return;
  session.ready = true;
  state.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
  emitSessionMetrics(session, state.emit);
}

/**
 * Compares the detected local dsh version against the plugin's own line
 * (`PLUGIN_VERSION`'s major.minor) and, on a mismatch or an unconfirmed
 * result, posts a timeline warning and logs the same message to stderr.
 * Never blocks the session: DSH's own handshake is what can fail startup.
 */
async function warnOnDshVersionMismatch(session: SessionState, state: DispatchState): Promise<void> {
  const dshVersion = await state.detectVersion(session.bridge.executable, {
    args: session.bridge.args ?? [],
    ...(state.launchEnv ? { env: state.launchEnv } : {}),
  }).catch(() => "");
  const status = matchVersionLine(PLUGIN_VERSION, dshVersion);
  if (status === "match") return;
  const message = versionWarningMessage(status, PLUGIN_VERSION, dshVersion);
  console.error(`[paseo-dsh-direct] ${message}`);
  state.emit({
    type: "timeline.item",
    sessionId: session.paseoId,
    item: { type: "notification", id: `dsh-version:${session.paseoId}`, level: "warning", message },
  });
}

async function promptSession(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  state: DispatchState,
): Promise<void> {
  const session = requireSession(state.sessions, input.sessionId);
  if (input.prompt.delivery === "steer") {
    if (isSyntheticCommandTurn(session)) {
      emitPromptFailure(input, "Wait for the running DSH command to finish", state.emit);
      return;
    }
    // Capture the turn before awaiting: the host compares the acknowledgement
    // against the turn it asked to steer, so re-reading `activeTurnId` after the
    // await (which a turn/end or new turn/start can change) would name the wrong
    // turn and make the host treat an accepted steer as unavailable.
    const turnId = session.activeTurnId;
    if (!turnId) {
      emitPromptFailure(input, "There is no active DSH turn to steer", state.emit);
      return;
    }
    if (input.prompt.input.type !== "message") {
      emitPromptFailure(input, "DSH cannot steer with a command", state.emit);
      return;
    }
    await session.bridge.request("session.steer", {
      sessionId: session.nativeId,
      content: toPromptParts(input.prompt.input.content),
      clientMessageId: input.prompt.clientMessageId,
    });
    emitPromptResult(input, { type: "steer", turnId }, state.emit);
    return;
  }
  if (session.activeTurnId || session.dispatch) {
    emitPromptFailure(input, "A DSH turn is already running", state.emit);
    return;
  }
  const prompt = input.prompt.input;
  let content: PromptPart[];
  if (prompt.type === "command") {
    const kind = session.commands.find((candidate) => candidate.name === prompt.name)?.kind;
    if (kind !== "skill") return runCommand(session, input, prompt, state.emit);
    // DSH loads a skill body when a user message starts with `/<skill>`.
    content = [{ type: "text", text: slashLine(prompt.name, prompt.arguments) }];
  } else {
    content = toPromptParts(prompt.content);
  }
  const dispatch = beginDispatch(session, "prompt", input.prompt.clientMessageId);
  try {
    const result = await session.bridge.request("session.prompt", { sessionId: session.nativeId, content });
    state.emit({
      type: "timeline.item",
      sessionId: session.paseoId,
      item: {
        type: "user_message",
        id: result.messageId,
        messageId: result.messageId,
        clientMessageId: input.prompt.clientMessageId,
        text: displayText(content),
      },
    });
    acceptTurn(session, input, dispatch, result.messageId, state.emit);
  } catch (error) {
    emitPromptFailure(input, errorMessage(error), state.emit);
  } finally {
    releaseDispatch(session, dispatch);
  }
}

async function runCommand(
  session: SessionState,
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  command: { name: string; arguments: string },
  emit: (event: ProviderEvent) => void,
): Promise<void> {
  const dispatch = beginDispatch(session, "command", input.prompt.clientMessageId);
  let request: Promise<BridgeMethods["session.command"]["result"]>;
  try {
    // DSH records command/run and command/done; the projector renders both.
    request = session.bridge.request(
      "session.command",
      {
        sessionId: session.nativeId,
        name: command.name,
        arguments: command.arguments,
      },
      SESSION_COMMAND_TIMEOUT_MS,
    );
  } catch (error) {
    releaseDispatch(session, dispatch);
    emitPromptFailure(input, errorMessage(error), emit);
    return;
  }
  // Attach a handler immediately so a timer win later cannot leave a rejection unhandled.
  const settled: Promise<CommandOutcome> = request.then(
    (result): CommandOutcome => ({ kind: "result", result }),
    (error): CommandOutcome => ({ kind: "error", error }),
  );
  const raced = await Promise.race([
    settled,
    new Promise<"ack">((resolve) => {
      dispatch.ackTimer = setTimeout(() => {
        dispatch.ackTimer = null;
        resolve("ack");
      }, COMMAND_ACK_GRACE_MS);
    }),
  ]);
  clearCommandAck(dispatch);
  if (
    raced === "ack" &&
    session.dispatch === dispatch &&
    !session.closed &&
    !session.activeTurnId
  ) {
    dispatch.acknowledged = true;
    // A real DSH turn/start keeps its own clock; a synthetic command turn has no footer metrics.
    acceptTurn(session, input, dispatch, dispatch.commandTurnId, emit, {
      measure: false,
      preserveCancel: true,
    });
    void settled.then((outcome) => {
      settleAcknowledgedCommand(session, dispatch, outcome, emit);
    });
    return;
  }
  const outcome = raced === "ack" ? await settled : raced;
  if (settlePendingCommand(session, input, dispatch, outcome, emit)) {
    await refreshCommands(session, emit);
  }
}

type CommandOutcome =
  | { kind: "result"; result: BridgeMethods["session.command"]["result"] }
  | { kind: "error"; error: unknown };

/** Settles a command whose acknowledgment did not win the race. Returns whether to refresh commands. */
function settlePendingCommand(
  session: SessionState,
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  dispatch: CommandDispatch,
  outcome: CommandOutcome,
  emit: (event: ProviderEvent) => void,
): boolean {
  try {
    if (session.closed) {
      emitPromptFailure(input, outcome.kind === "error" ? errorMessage(outcome.error) : "DSH session closed during command", emit);
      return false;
    }
    // A real turn owns its result even if the command RPC subsequently fails.
    if (dispatch.observedTurn || (outcome.kind === "result" && outcome.result.running)) {
      acceptTurn(session, input, dispatch, dispatch.commandTurnId, emit);
      return false;
    }
    if (outcome.kind === "error") {
      cancelCommandAfterTimeout(session, outcome.error);
      emitPromptFailure(input, errorMessage(outcome.error), emit);
      return false;
    }
    emitPromptResult(input, { type: "completed" }, emit);
    return true;
  } finally {
    releaseDispatch(session, dispatch);
  }
}

function beginDispatch(session: SessionState, kind: "prompt", clientMessageId: string): PromptDispatch;
function beginDispatch(session: SessionState, kind: "command", clientMessageId: string): CommandDispatch;
function beginDispatch(session: SessionState, kind: Dispatch["kind"], clientMessageId: string): Dispatch {
  session.cancelRequest = null;
  const base = {
    clientMessageId,
    sawRunning: false,
    deferred: null,
  };
  const dispatch: Dispatch = kind === "command"
    ? {
        ...base,
        kind,
        commandTurnId: `dsh-command-${clientMessageId}`,
        acknowledged: false,
        observedTurn: false,
        ackTimer: null,
      }
    : { ...base, kind };
  session.dispatch = dispatch;
  return dispatch;
}

/** Report the dispatch as a Paseo turn, settling a terminal DSH sent before the RPC returned. */
function acceptTurn(
  session: SessionState,
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  dispatch: Dispatch,
  turnId: string,
  emit: (event: ProviderEvent) => void,
  options: { measure?: boolean; preserveCancel?: boolean } = {},
): void {
  emitPromptResult(input, { type: "turn", turnId }, emit);
  startTurn(
    session,
    turnId,
    emit,
    options.measure !== false,
    options.preserveCancel === true,
  );
  if (dispatch.deferred) finishTurn(session, dispatch.deferred, emit);
}

/** True while Paseo sees an early-acknowledged command turn that has no DSH turn behind it. */
function isSyntheticCommandTurn(session: SessionState): boolean {
  const dispatch = session.dispatch;
  return (
    dispatch?.kind === "command" &&
    dispatch.acknowledged &&
    !dispatch.observedTurn &&
    session.activeTurnId === dispatch.commandTurnId
  );
}

function isAcknowledgedCommand(dispatch: Dispatch | null | undefined): boolean {
  return dispatch?.kind === "command" && dispatch.acknowledged;
}

/** Settles a command that Paseo already sees as an active turn. */
function settleAcknowledgedCommand(
  session: SessionState,
  dispatch: CommandDispatch,
  outcome: CommandOutcome,
  emit: (event: ProviderEvent) => void,
): void {
  if (session.dispatch !== dispatch) return;
  releaseDispatch(session, dispatch);
  if (session.closed || session.activeTurnId !== dispatch.commandTurnId || dispatch.observedTurn) return;
  if (outcome.kind === "error") {
    cancelCommandAfterTimeout(session, outcome.error);
    finishCommandTurn(
      session,
      session.cancelRequest
        ? { state: "canceled" }
        : { state: "failed", error: { message: errorMessage(outcome.error) } },
      emit,
    );
    return;
  }
  if (outcome.result.running) return;
  finishCommandTurn(
    session,
    session.cancelRequest ? { state: "canceled" } : { state: "completed" },
    emit,
  );
}

function cancelCommandAfterTimeout(session: SessionState, error: unknown): void {
  if (error instanceof BridgeRequestTimeoutError) void cancelTimedOutCommand(session);
}

async function cancelTimedOutCommand(session: SessionState): Promise<void> {
  if (session.closed) return;
  try {
    await session.bridge.request(
      "session.cancel",
      { sessionId: session.nativeId },
      COMMAND_CANCEL_TIMEOUT_MS,
    );
  } catch {
    // The command request already failed; stopping it is best effort.
  }
}

function clearCommandAck(dispatch: Dispatch | null | undefined): void {
  if (dispatch?.kind !== "command" || !dispatch.ackTimer) return;
  clearTimeout(dispatch.ackTimer);
  dispatch.ackTimer = null;
}

function releaseDispatch(session: SessionState, dispatch: Dispatch): void {
  clearCommandAck(dispatch);
  if (session.dispatch !== dispatch) return;
  session.dispatch = null;
  if (!session.activeTurnId) {
    session.turnMeasurement = undefined;
    session.cancelRequest = null;
  }
}

async function fetchCommands(bridge: DshBridge, sessionId: string): Promise<SlashCommand[]> {
  try {
    const { commands } = await bridge.request("session.commands", { sessionId });
    return Array.isArray(commands) ? commands : [];
  } catch {
    return [];
  }
}

async function refreshCommands(
  session: SessionState,
  emit: (event: ProviderEvent) => void,
): Promise<void> {
  const commands = await fetchCommands(session.bridge, session.nativeId);
  if (session.closed || JSON.stringify(commands) === JSON.stringify(session.commands)) return;
  const hadPlan = hasPlanCommand(session);
  session.commands = commands;
  if (hadPlan !== hasPlanCommand(session)) emitConfig(session, emit);
  emitCommands(session, emit);
}

function emitCommands(session: SessionState, emit: (event: ProviderEvent) => void): void {
  emit({
    type: "session.commands",
    sessionId: session.paseoId,
    commands: session.commands.map((command) => ({
      name: command.name,
      description: command.description,
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    })),
  });
}

async function interruptSession(
  input: Extract<ProviderInput, { type: "session.interrupt" }>,
  state: DispatchState,
): Promise<void> {
  const session = requireSession(state.sessions, input.sessionId);
  const dispatch = session.dispatch;
  // Concurrent stops share a single request until the operation ends or cancellation fails.
  const cancel = session.cancelRequest ??= session.bridge.request("session.cancel", { sessionId: session.nativeId });
  try {
    await cancel;
  } catch (error) {
    if (session.cancelRequest === cancel) session.cancelRequest = null;
    throw error;
  }
  if (dispatch && session.dispatch === dispatch && isSyntheticCommandTurn(session)) {
    // Paseo waits only briefly after acknowledging an interrupt; settle the
    // command turn now instead of waiting for the aborted command RPC to reject.
    finishCommandTurn(session, { state: "canceled" }, state.emit);
    releaseDispatch(session, dispatch);
  }
  state.emit({ type: "request.completed", requestId: input.requestId });
}

async function configureSession(
  input: Extract<ProviderInput, { type: "session.configure" }>,
  state: DispatchState,
): Promise<void> {
  const session = requireSession(state.sessions, input.sessionId);
  if (session.activeTurnId || session.dispatch) {
    state.emit({
      type: "request.failed",
      requestId: input.requestId,
      error: { message: "Wait for the active DSH turn before changing configuration" },
    });
    return;
  }
  validateSettings(input.changes.settings ?? {});
  const source = session.bridge.initialized.catalog;
  const currentModel = modelId(source, session.open.model) ?? session.config.model;
  const currentMode = session.open.preset ?? session.config.mode;
  const currentThinking = session.open.model?.reasoningEffort ?? session.config.thinkingOption;
  const model = nullableChange(input.changes.model, currentModel);
  const next: ProviderSessionConfig = {
    ...session.config,
    model,
    mode: nullableChange(input.changes.mode, currentMode),
    thinkingOption: nullableChange(input.changes.thinkingOption, model === currentModel ? currentThinking : undefined),
    settings: input.changes.settings
      ? { ...session.config.settings, ...input.changes.settings }
      : session.config.settings,
  };
  const modelChanged =
    input.changes.model !== undefined || input.changes.thinkingOption !== undefined;
  let selection: ModelSelection | undefined;
  if (modelChanged) {
    const current = session.open.model;
    selection =
      input.changes.model === undefined && current && !findModel(source, current)
        ? {
            provider: current.provider,
            model: current.model,
            ...(next.thinkingOption ? { reasoningEffort: next.thinkingOption } : {}),
          }
        : selectModel(source, next.model, input.changes.thinkingOption === null ? null : next.thinkingOption);
  }
  const preset = input.changes.mode === null
    ? source.defaultPreset
    : input.changes.mode;
  const permissionPreset = selectedPermissionPreset(
    input.changes.settings ?? {},
    source,
  );
  const planMode = input.changes.settings?.[PLAN_MODE_SETTING];
  if (typeof planMode === "boolean" && planMode !== session.planMode) {
    await setPlanMode(session, planMode);
  }
  const teamMode = input.changes.settings?.[TEAM_MODE_SETTING];
  const configured = await session.bridge.request("session.configure", {
    sessionId: session.nativeId,
    ...(selection ? { model: selection } : {}),
    ...(preset ? { preset } : {}),
    ...(permissionPreset ? { permissionPreset } : {}),
    ...(typeof teamMode === "boolean" ? { teamMode } : {}),
  });
  session.config = { ...next, thinkingOption: configured.model?.reasoningEffort };
  session.open = {
    ...session.open,
    model: configured.model,
    preset: configured.preset,
    permissionPreset: configured.permissionPreset,
  };
  if (typeof configured.teamMode === "boolean") session.teamMode = configured.teamMode;
  emitConfig(session, state.emit);
  state.emit({ type: "request.completed", requestId: input.requestId });
}

async function respondToPermission(
  input: Extract<ProviderInput, { type: "session.permission" }>,
  state: DispatchState,
): Promise<void> {
  const session = requireSession(state.sessions, input.sessionId);
  const interaction = session.pendingInteractions.get(input.permissionId);
  if (!interaction) throw new Error(`Unknown DSH interaction: ${input.permissionId}`);
  const plan = planReview(interaction);
  let params: BridgeMethods["interaction.respond"]["params"];
  if (plan) {
    const response = input.response;
    const approve = response.behavior === "allow" &&
      (response.selectedActionId === undefined || response.selectedActionId === "approve-plan");
    // Paseo sends the secondary plan action as deny. It is an answer to DSH's
    // question, whereas an interruption or an ordinary deny cancels that question.
    const keepPlanning = response.behavior === "deny" && !response.interrupt &&
      response.selectedActionId === "keep-planning";
    params = approve || keepPlanning
      ? { requestId: input.permissionId, answers: [{
          id: plan.question.id,
          selected: [approve ? plan.approve : plan.keepPlanning],
        }] }
      : { requestId: input.permissionId, outcome: "rejected" };
  } else {
    params = interaction.kind === "questions" && input.response.behavior === "allow"
      ? { requestId: input.permissionId, answers: questionAnswers(interaction.questions ?? [], input.response) }
      : {
          requestId: input.permissionId,
          outcome: input.response.behavior === "allow" ? "allowed-once" : "rejected",
        };
  }
  await session.bridge.request("interaction.respond", params);
  if (session.pendingInteractions.delete(input.permissionId)) {
    state.emit({
      type: "session.permission_resolved",
      sessionId: session.paseoId,
      permissionId: input.permissionId,
    });
  }
}

async function canStopRuntime(
  input: Extract<ProviderInput, { type: "session.can_stop_runtime" }>,
  state: DispatchState,
): Promise<void> {
  const session = requireSession(state.sessions, input.sessionId);
  const respond = (canStop: boolean) => state.emit({
    type: "session.can_stop_runtime",
    requestId: input.requestId,
    sessionId: input.sessionId,
    canStop,
  });
  // A failed or already-torn-down session must not keep its runtime pinned: the
  // host asks before closing it, and only a live bridge can still have work.
  if (session.closed) {
    respond(true);
    return;
  }
  if (!isProviderSessionIdle(session)) {
    respond(false);
    return;
  }
  const revision = session.activityRevision;
  const result = await session.bridge.request(
    "session.can_stop_runtime",
    { sessionId: session.nativeId },
    RUNTIME_SAFETY_TIMEOUT_MS,
  );
  if (typeof result?.canStop !== "boolean") {
    throw new Error("Invalid DSH runtime safety response");
  }
  respond(
    result.canStop &&
    state.sessions.get(input.sessionId) === session &&
    session.activityRevision === revision &&
    isProviderSessionIdle(session),
  );
}

function isProviderSessionIdle(session: SessionState): boolean {
  return (
    session.ready &&
    !session.closed &&
    session.config.persist &&
    !session.activeTurnId &&
    !session.dispatch &&
    session.pendingInteractions.size === 0 &&
    session.pendingOperations === 0 &&
    ![...session.children.values()].some((child) => child.activeTurnId !== null)
  );
}

async function closeSession(
  input: Extract<ProviderInput, { type: "session.close" }>,
  state: DispatchState,
): Promise<void> {
  const closing = requireSession(state.sessions, input.sessionId);
  const wasClosed = closing.closed;
  clearCommandAck(closing.dispatch);
  for (const permissionId of closing.pendingInteractions.keys()) {
    state.emit({ type: "session.permission_resolved", sessionId: closing.paseoId, permissionId });
  }
  closing.pendingInteractions.clear();
  closing.closed = true;
  state.jobsObserver?.onSessionClosed(closing.paseoId);
  closing.releaseBridgeListeners.forEach((release) => release());
  flushAndDisposeSessionCoalescer(closing);
  let failure: unknown;
  let ownedAtCleanup = false;
  try {
    if (!wasClosed) {
      try {
        await closing.bridge.request("session.close", { sessionId: closing.nativeId });
      } catch (error) {
        failure = error;
      }
    }
  } finally {
    try {
      await state.closeBridge(closing.bridge);
    } catch (error) {
      // A failed session's bridge is already dead; its close failure must not
      // turn a later close acknowledgement into a retryable request failure.
      if (!wasClosed) failure ??= error;
    } finally {
      // A concurrent open may have replaced this session while its native close
      // or bridge close was in flight. Check after the await: the replacement owns
      // this id now, so do not delete it or report the old session as closed.
      ownedAtCleanup = state.sessions.get(input.sessionId) === closing;
      if (ownedAtCleanup) {
        state.sessions.delete(input.sessionId);
        for (const child of closing.children.values()) {
          if (child.opened && closing.subsessionsEnabled && child.activeTurnId) {
            finishChildTurn(closing, child, { state: "canceled" }, state.emit);
          }
        }
        if (closing.activeTurnId) {
          if (isSyntheticCommandTurn(closing)) {
            finishCommandTurn(closing, { state: "canceled" }, state.emit);
          } else {
            finishTurn(closing, { state: "canceled" }, state.emit);
          }
        }
        state.emit({ type: "session.closed", sessionId: input.sessionId });
      }
    }
  }
  // The replacement owns this id, so the old close was superseded; report the
  // request as completed instead of asking the host to retry it.
  if (failure !== undefined && ownedAtCleanup) throw failure;
  state.emit({ type: "request.completed", requestId: input.requestId });
}

/** Drops an already-failed session so a new open can register the same id. */
async function retireClosedSession(session: SessionState, state: DispatchState): Promise<void> {
  state.sessions.delete(session.paseoId);
  await state.closeBridge(session.bridge).catch(() => undefined);
}

function trimmedEnvValue(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function ensureChildSession(
  session: SessionState,
  info: {
    sessionId: string;
    parentSessionId: string;
    cwd?: string;
    agentPreset?: string;
    label?: string;
    provider?: string;
  },
): ChildSessionState {
  const existing = session.children.get(info.sessionId);
  if (existing) {
    if (info.cwd) existing.cwd = info.cwd;
    if (info.agentPreset) existing.agentPreset = info.agentPreset;
    if (info.label) existing.label = info.label;
    if (info.provider) existing.provider = info.provider;
    return existing;
  }
  const child: ChildSessionState = {
    nativeId: info.sessionId,
    parentNativeId: info.parentSessionId,
    parentPaseoId:
      info.parentSessionId === session.nativeId ? session.paseoId : info.parentSessionId,
    cwd: info.cwd || session.open.cwd,
    ...(info.agentPreset ? { agentPreset: info.agentPreset } : {}),
    ...(info.label ? { label: info.label } : {}),
    ...(info.provider ? { provider: info.provider } : {}),
    projector: new TimelineProjector(
      info.sessionId,
      session.pluginCardsEnabled,
      info.parentSessionId,
    ),
    activeTurnId: null,
    admitted: false,
    opened: false,
    pendingEvents: [],
  };
  session.children.set(info.sessionId, child);
  return child;
}

function getPendingSubagentCalls(
  session: SessionState,
  parentNativeId: string,
): PendingSubagentCall[] {
  let list = session.pendingSubagentCalls.get(parentNativeId);
  if (!list) {
    list = [];
    session.pendingSubagentCalls.set(parentNativeId, list);
  }
  return list;
}

function observeProjectedSubagentCalls(
  session: SessionState,
  parentNativeId: string,
  event: ProviderEvent,
  emit?: (event: ProviderEvent) => void,
): void {
  if (
    event.type !== "timeline.item" ||
    event.item.type !== "tool_call" ||
    event.item.detail.type !== "sub_agent"
  ) {
    return;
  }
  const { callId, detail, status } = event.item;
  const calls = getPendingSubagentCalls(session, parentNativeId);
  if (status !== "running" && !detail.childSessionId) {
    const idx = calls.findIndex((candidate) => candidate.callId === callId && !candidate.childSessionId);
    if (idx >= 0) {
      calls.splice(idx, 1);
      if (emit) flushWaitingChildren(session, parentNativeId, emit);
    }
    return;
  }
  let pending = calls.find((candidate) => candidate.callId === callId);
  if (!pending) {
    pending = {
      callId,
      ...(detail.subAgentType ? { subAgentType: detail.subAgentType } : {}),
      ...(detail.description ? { description: detail.description } : {}),
      ...(detail.childSessionId ? { childSessionId: detail.childSessionId } : {}),
    };
    calls.push(pending);
  } else {
    if (detail.subAgentType) pending.subAgentType = detail.subAgentType;
    if (detail.description) pending.description = detail.description;
    if (detail.childSessionId) pending.childSessionId = detail.childSessionId;
  }
  if (pending.childSessionId) {
    for (const other of calls) {
      if (other !== pending && other.childSessionId === pending.childSessionId) {
        other.childSessionId = undefined;
      }
    }
    const child = session.children.get(pending.childSessionId);
    if (child) {
      child.toolCallId = pending.callId;
      child.description ??= pending.description;
      child.subAgentType ??= pending.subAgentType;
      const pendingIndex = calls.indexOf(pending);
      if (pendingIndex >= 0) calls.splice(pendingIndex, 1);
      if (emit) {
        ensureChildOpened(session, child, emit);
        flushWaitingChildren(session, parentNativeId, emit);
      }
    }
  }
}

function recordSubagentCatalogMeta(
  session: SessionState,
  parentNativeId: string,
  event: DshSessionEvent,
): ChildSessionState | undefined {
  if (event.data.mode === "external") return undefined;
  const childId =
    typeof event.data.childId === "string" && event.data.childId.trim()
      ? event.data.childId.trim()
      : undefined;
  if (!childId) return undefined;
  const label =
    typeof event.data.label === "string" && event.data.label.trim()
      ? event.data.label.trim()
      : undefined;
  return ensureChildSession(session, {
    sessionId: childId,
    parentSessionId: parentNativeId,
    ...(label ? { label } : {}),
  });
}

function handleSubagentCatalogEvent(
  session: SessionState,
  parentNativeId: string,
  event: DshSessionEvent,
  emit: (event: ProviderEvent) => void,
): void {
  const child = recordSubagentCatalogMeta(session, parentNativeId, event);
  if (child) ensureChildOpened(session, child, emit);
}

function hasAmbiguousPendingSubagentCall(
  session: SessionState,
  child: ChildSessionState,
): boolean {
  if (child.toolCallId) return false;
  const calls = session.pendingSubagentCalls.get(child.parentNativeId) ?? [];
  if (calls.some((candidate) => candidate.childSessionId === child.nativeId)) return false;
  const unassigned = calls.filter((candidate) => !candidate.childSessionId);
  if (child.label) {
    const byLabel = unassigned.filter((candidate) => candidate.description === child.label);
    if (byLabel.length > 1) return true;
    if (byLabel.length === 1) return false;
  }
  return unassigned.length > 1;
}

function correlateChildWithParentCall(
  session: SessionState,
  child: ChildSessionState,
  emit?: (event: ProviderEvent) => void,
): void {
  if (emit && !child.toolCallId) session.coalescer.flush(child.parentNativeId);
  if (!child.toolCallId) {
    const calls = session.pendingSubagentCalls.get(child.parentNativeId) ?? [];
    const exact = calls.find((candidate) => candidate.childSessionId === child.nativeId);
    let pending = exact;
    if (!pending && !hasAmbiguousPendingSubagentCall(session, child)) {
      const unassigned = calls.filter((candidate) => !candidate.childSessionId);
      pending =
        (child.label
          ? unassigned.find((candidate) => candidate.description === child.label)
          : undefined) ?? unassigned[0];
    }
    if (pending) {
      pending.childSessionId ??= child.nativeId;
      child.toolCallId = pending.callId;
      child.description ??= pending.description;
      child.subAgentType ??= pending.subAgentType;
    }
  }
  if (child.toolCallId) {
    const parentProjector =
      child.parentNativeId === session.nativeId
        ? session.projector
        : session.children.get(child.parentNativeId)?.projector;
    const updatedTool = parentProjector?.attachSubagentChild(child.toolCallId, child.nativeId);
    if (updatedTool && emit) {
      const parentChild = session.children.get(child.parentNativeId);
      if (child.parentNativeId === session.nativeId || (parentChild?.opened && session.subsessionsEnabled)) {
        emit(updatedTool);
      } else if (parentChild && session.subsessionsEnabled) {
        parentChild.pendingEvents.push(updatedTool);
      }
    }
  }
}

function ensureChildOpened(
  session: SessionState,
  child: ChildSessionState,
  emit: (event: ProviderEvent) => void,
  force = false,
): void {
  if (session.closed) return;
  child.admitted = true;
  if (!child.opened || !child.toolCallId) {
    correlateChildWithParentCall(session, child, emit);
  }
  if (child.opened || !session.subsessionsEnabled) return;
  if (!force && hasAmbiguousPendingSubagentCall(session, child)) return;
  if (child.parentNativeId !== session.nativeId) {
    const parentChild = session.children.get(child.parentNativeId);
    if (!parentChild) return;
    ensureChildOpened(session, parentChild, emit, force);
    if (!parentChild.opened || child.opened) return;
  }
  child.opened = true;
  const title =
    child.agentPreset ??
    child.subAgentType ??
    (child.provider === "fork" ? "Fork" : "Subagent");
  const description = child.label ?? child.description;
  emit({
    type: "session.opened",
    sessionId: child.nativeId,
    parentSessionId: child.parentPaseoId,
    capabilities: [],
    restoration: "parent",
    cwd: child.cwd || session.open.cwd,
    title,
    ...(description ? { description } : {}),
    ...(child.toolCallId ? { toolCallId: child.toolCallId } : {}),
  });
  for (const buffered of child.pendingEvents.splice(0)) {
    emit(buffered);
  }
  session.coalescer.flush(child.nativeId);
  flushWaitingChildren(session, child.nativeId, emit);
}

function createSessionCoalescer(
  getSession: () => SessionState,
  emit: (event: ProviderEvent) => void,
  config: StreamCoalesceConfig,
): StreamCoalescer {
  return new StreamCoalescer({
    ...config,
    onFlush: (key, event) => {
      const session = getSession();
      const child = key === session.nativeId ? undefined : session.children.get(key);
      if (key !== session.nativeId && (!child || !session.subsessionsEnabled)) return;
      const projector = child ? child.projector : session.projector;
      const targetNativeId = child ? child.nativeId : session.nativeId;
      const materialized =
        event.type === "timeline.item" && event.item.type === "tool_call"
          ? (projector.latestToolCall(event.item.callId, event.timestamp) ?? event)
          : event;
      observeProjectedSubagentCalls(session, targetNativeId, materialized, emit);
      if (child) emitChildEvent(session, child, materialized, emit);
      else emit(materialized);
    },
  });
}

function flushAndDisposeSessionCoalescer(session: SessionState): void {
  session.coalescer.flush(session.nativeId);
  for (const child of session.children.values()) {
    if (child.opened && session.subsessionsEnabled) {
      session.coalescer.flush(child.nativeId);
    } else {
      session.coalescer.discard(child.nativeId);
    }
  }
  session.coalescer.dispose();
}

function emitChildEvent(
  session: SessionState,
  child: ChildSessionState,
  event: ProviderEvent,
  emit: (event: ProviderEvent) => void,
): void {
  if (!session.subsessionsEnabled) return;
  if (child.opened) {
    emit(event);
  } else {
    child.pendingEvents.push(event);
  }
}

function flushWaitingChildren(
  session: SessionState,
  parentNativeId: string,
  emit: (event: ProviderEvent) => void,
): void {
  for (const child of session.children.values()) {
    if (child.parentNativeId === parentNativeId && child.admitted && !child.opened) {
      ensureChildOpened(session, child, emit);
    }
  }
}

function finishChildTurn(
  session: SessionState,
  child: ChildSessionState,
  terminal: TurnTerminal,
  emit: (event: ProviderEvent) => void,
  fallbackTurnId?: string,
): void {
  const turnId = child.activeTurnId ?? fallbackTurnId;
  child.activeTurnId = null;
  if (!turnId || !session.subsessionsEnabled) return;
  emitChildEvent(
    session,
    child,
    {
      type: "session.turn",
      sessionId: child.nativeId,
      turnId,
      state: terminal.state,
      ...(terminal.state === "failed"
        ? { error: terminal.error ?? { message: "DSH subagent turn failed" } }
        : {}),
    },
    emit,
  );
}

function replayOrSeedSubagent(
  session: SessionState,
  subagent: SubagentSessionSnapshot,
  replay: boolean,
  emit: (event: ProviderEvent) => void,
): void {
  const child = ensureChildSession(session, subagent);
  for (const event of subagent.events) {
    if (
      event.type === "agent-preset/selected" &&
      typeof event.data.agentPreset === "string" &&
      event.data.agentPreset
    ) {
      child.agentPreset = event.data.agentPreset;
    } else if (event.type === "subagent/descriptor") {
      if (typeof event.data.label === "string" && event.data.label) {
        child.label = event.data.label;
      }
      if (typeof event.data.provider === "string" && event.data.provider) {
        child.provider = event.data.provider;
      }
    }
  }
  if (!replay) {
    correlateChildWithParentCall(session, child);
    child.projector.seed(subagent.events);
    for (const event of subagent.events) {
      if (event.type === "subagent/catalog") {
        recordSubagentCatalogMeta(session, child.nativeId, event);
      }
    }
    return;
  }
  ensureChildOpened(session, child, emit, true);
  let activeTurnId: string | null = null;
  let lastTurnId: string | null = null;
  let lastTurnTerminal: TurnTerminal | null = null;
  for (const event of subagent.events) {
    if (event.type === "subagent/catalog") {
      recordSubagentCatalogMeta(session, child.nativeId, event);
      continue;
    }
    if (event.type === "turn/start") {
      activeTurnId = `turn:${child.nativeId}:${event.seq}`;
      lastTurnTerminal = null;
      continue;
    }
    if (event.type === "turn/end") {
      lastTurnId = activeTurnId ?? `turn:${child.nativeId}:${event.seq}`;
      lastTurnTerminal = classifyTurnEnd(event.data);
      activeTurnId = null;
    }
    for (const projected of child.projector.projectEvent(event)) {
      observeProjectedSubagentCalls(session, child.nativeId, projected, emit);
      if (session.subsessionsEnabled) emit(projected);
    }
    if (session.subsessionsEnabled) {
      for (const image of toolImageMessages(child.nativeId, event, event.images ?? [])) {
        emit(image);
      }
    }
  }
  if (activeTurnId) {
    child.activeTurnId = activeTurnId;
    if (session.subsessionsEnabled) {
      emit({
        type: "session.turn",
        sessionId: child.nativeId,
        turnId: activeTurnId,
        state: "started",
      });
    }
    return;
  }
  const terminal = lastTurnTerminal ?? { state: "completed" as const };
  const turnId = lastTurnId ?? `turn:${child.nativeId}:0`;
  if (session.subsessionsEnabled) {
    emit({
      type: "session.turn",
      sessionId: child.nativeId,
      turnId,
      state: terminal.state,
      ...(terminal.state === "failed"
        ? { error: terminal.error ?? { message: "DSH subagent turn failed" } }
        : {}),
    });
  }
}

function validateAdmission(
  input: ProviderInput,
  sessions: Map<string, SessionState>,
  capabilities: readonly string[],
): void {
  requireProviderCapabilities(capabilities, input);
  if (input.type === "session.open") {
    // A session stays registered after its bridge fails so the host can still ask
    // whether the runtime may stop; opening it again is how a failed agent recovers.
    const existing = sessions.get(input.sessionId);
    if (existing && !existing.closed) {
      throw new Error(`Session already exists: ${input.sessionId}`);
    }
    return;
  }
  if (input.type === "session.can_stop_runtime") return;
  if ("sessionId" in input && !sessions.has(input.sessionId)) {
    throw new Error(`Unknown session: ${input.sessionId}`);
  }
}

function validateSettingTypes(values: Readonly<Record<string, unknown>>, prefix: string): void {
  const permissionPreset = values[PERMISSION_PRESET_SETTING];
  if (permissionPreset !== undefined && typeof permissionPreset !== "string") {
    throw new Error(`DSH ${prefix}permissionPreset must be a string`);
  }
  const planMode = values[PLAN_MODE_SETTING];
  if (planMode !== undefined && typeof planMode !== "boolean") {
    throw new Error(`DSH ${prefix}planMode must be a boolean`);
  }
  const teamMode = values[TEAM_MODE_SETTING];
  if (teamMode !== undefined && typeof teamMode !== "boolean") {
    throw new Error(`DSH ${prefix}teamMode must be a boolean`);
  }
}

export function validateSessionConfig(config: ProviderSessionConfig): void {
  validateSettings(config.settings);
  // Paseo stores provider options under providerOptions for agents created before
  // the settings split, and sends them again on resume. Rejecting the whole bag
  // made those agents unopenable; accept exactly the keys this provider
  // implements and name any other key.
  const options = config.providerOptions ?? {};
  const unsupported = Object.keys(options).filter((key) => !SESSION_SETTING_KEYS.has(key));
  if (unsupported.length > 0) {
    throw new Error(
      `DSH does not support session config: ${unsupported.map((key) => `providerOptions.${key}`).join(", ")}`,
    );
  }
  validateSettingTypes(options, "providerOptions.");
}

/** The settings a session opens with: stored providerOptions first, explicit settings win. */
function sessionSettings(config: ProviderSessionConfig): Record<string, unknown> {
  return { ...config.providerOptions, ...config.settings };
}

/**
 * Tool-result images become ordinary assistant messages carrying markdown, which
 * is how Paseo renders an image with its preview and open-in-tab affordance. The
 * item id is derived from the event seq and the block index so the same event
 * replayed twice maps onto the same row.
 */
function toolImageMessages(
  paseoSessionId: string,
  event: DshSessionEvent,
  images: readonly ToolImageOutcome[],
): ProviderEvent[] {
  if (!Array.isArray(images) || images.length === 0) return [];
  const events: ProviderEvent[] = [];
  for (const image of images) {
    if (image.status === "unavailable") continue;
    const id = `tool-image:${event.seq}:${image.index}`;
    if (image.status === "failed") {
      events.push({
        type: "timeline.item",
        sessionId: paseoSessionId,
        item: {
          type: "notification",
          id,
          level: "warning",
          message: `Could not load the image from this tool result (${image.code}).`,
        },
      });
      continue;
    }
    const label = image.name ?? "Image";
    const alt = label.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
    const href = pathToFileURL(image.path).href.replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
    events.push({
      type: "timeline.item",
      sessionId: paseoSessionId,
      item: {
        type: "assistant_message",
        id,
        messageId: id,
        // Surrounding newlines keep the image a standalone paragraph when Paseo
        // merges adjacent assistant text.
        text: `\n\n![${alt}](${href})\n\n`,
      },
    });
  }
  return events;
}

function emitConfig(session: SessionState, emit: (event: ProviderEvent) => void): void {
  emit({
    type: "session.config",
    sessionId: session.paseoId,
    config: configState(session, session.bridge.initialized.catalog),
  });
}

function hasPlanCommand(session: SessionState): boolean {
  return session.commands.some((command) => command.name === "plan" && command.kind === "command");
}

function latestPlanMode(events: readonly { type: string; data: Record<string, unknown> }[]): boolean {
  const last = events.findLast((event) => event.type === "plan/mode");
  return last?.data.active === true;
}

function latestTeamMode(events: readonly { type: string; data: Record<string, unknown> }[]): boolean {
  const last = events.findLast((event) => event.type === "team/mode");
  return last?.data.enabled === true;
}

/** Toggle plan mode through DSH's own `/plan` command, which records `plan/mode`. */
async function setPlanMode(session: SessionState, active: boolean): Promise<void> {
  const result = await session.bridge.request("session.command", {
    sessionId: session.nativeId,
    name: "plan",
    arguments: active ? "" : "off",
  });
  if (result.kind === "error") throw new Error(result.text ?? "DSH /plan failed");
  // Entry can be queued until the next step; reflect the requested state now.
  session.planMode = active;
}

const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/u;

/** Map Paseo MCP servers to dsh-mcp-client entries. */
function bridgeMcpServers(servers: ProviderSessionConfig["mcpServers"]): BridgeMcpServer[] {
  return Object.entries(servers).map(([name, server]): BridgeMcpServer => {
    if (!MCP_SERVER_NAME.test(name)) {
      throw new Error(`DSH MCP server names must match ${String(MCP_SERVER_NAME)}: ${name}`);
    }
    if (server.type === "sse") {
      throw new Error(`DSH supports stdio and streamable HTTP MCP servers, not SSE: ${name}`);
    }
    return server.type === "stdio"
      ? {
          serverName: name,
          transport: "stdio",
          command: server.command,
          ...(server.args ? { args: server.args } : {}),
          ...(server.env ? { env: server.env } : {}),
        }
      : {
          serverName: name,
          transport: "streamable-http",
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
        };
  });
}

function preapprovedTools(config: ProviderSessionConfig) {
  return (config.toolPolicy?.preapproved ?? []).map((grant) => {
    if (!Object.hasOwn(config.mcpServers, grant.server)) {
      throw new Error(`Tool policy names MCP server '${grant.server}' that is not configured`);
    }
    return { server: grant.server, tool: grant.tool };
  });
}

const catalogs = new WeakMap<BridgeCatalog, ProviderCatalog>();

/** Paseo view of a bridge catalog; a bridge's catalog never changes, so it is built once. */
function catalog(source: BridgeCatalog): ProviderCatalog {
  let mapped = catalogs.get(source);
  if (!mapped) catalogs.set(source, (mapped = buildCatalog(source)));
  return mapped;
}

function buildCatalog(source: BridgeCatalog): ProviderCatalog {
  const nameCounts = new Map<string, number>();
  for (const model of source.models) nameCounts.set(model.name, (nameCounts.get(model.name) ?? 0) + 1);
  const defaultModel = findModel(source, source.defaultModel);
  return {
    models: source.models.map((model) => {
      const configured = model === defaultModel ? source.defaultModel?.reasoningEffort : undefined;
      const defaultThinkingOptionId = [configured, model.defaultEffort].find(
        (id) => id && model.reasoningEfforts?.some((option) => option.id === id),
      );
      return {
        id: model.id,
        label: nameCounts.get(model.name)! > 1 ? `${model.name} (${model.providerName})` : model.name,
        description: model === defaultModel && source.defaultModelFallback
          ? `${model.providerName} · Selected because the configured default is unavailable`
          : model.providerName,
        metadata: { provider: model.provider, model: model.model },
        thinkingOptions: model.reasoningEfforts?.map((effort) => ({
          id: effort.id,
          label: effort.name,
          description: effort.description,
          isDefault: effort.id === defaultThinkingOptionId,
        })),
        defaultThinkingOptionId,
      };
    }),
    modes: source.presets.map((preset) => ({
      id: preset.id,
      label: preset.name ?? preset.id,
      description: preset.description,
    })),
    defaultModel: defaultModel?.id,
    defaultMode: source.defaultPreset,
  };
}

function configState(session: SessionState, source: BridgeCatalog): ProviderConfigState {
  const available = catalog(source);
  const thinking = session.open.model?.reasoningEffort ?? session.config.thinkingOption;
  const selectedModelId = modelId(source, session.open.model) ?? session.config.model;
  return {
    model: selectedModelId,
    mode: session.open.preset ?? session.config.mode,
    thinkingOption: thinking,
    models: available.models,
    modes: available.modes,
    thinkingOptions:
      source.models
        .find((model) => model.id === selectedModelId)
        ?.reasoningEfforts?.map((effort) => ({
          id: effort.id,
          label: effort.name,
          description: effort.description,
          isDefault: effort.id === thinking,
        })) ?? [],
    settings: [
      ...(source.permissionPresets?.length
        ? [
            {
              type: "select" as const,
              id: PERMISSION_PRESET_SETTING,
              label: "Permissions",
              description: "DSH permission and sandbox preset for this session",
              value: session.open.permissionPreset ?? source.defaultPermissionPreset ?? null,
              options: source.permissionPresets.map((preset) => ({
                label: preset.name,
                value: preset.id,
              })),
            },
          ]
        : []),
      ...(hasPlanCommand(session)
        ? [
            {
              type: "toggle" as const,
              id: PLAN_MODE_SETTING,
              label: "Plan mode",
              description: "DSH plan mode: explore and propose a plan before editing",
              value: session.planMode,
            },
          ]
        : []),
      ...(session.bridge.initialized.capabilities.teamMode === true
        ? [
            {
              type: "toggle" as const,
              id: TEAM_MODE_SETTING,
              label: "Agent Teams",
              description: "DSH Agent Teams: shared task board and team policy for subagent trees",
              value: session.teamMode,
            },
          ]
        : []),
    ],
  };
}

function findModel(source: BridgeCatalog, selection: ModelSelection | undefined) {
  if (!selection) return undefined;
  return source.models.find(
    (model) =>
      model.provider === selection.provider && model.model === selection.model,
  );
}

function modelId(source: BridgeCatalog, selection?: ModelSelection): string | undefined {
  if (!selection) return undefined;
  return findModel(source, selection)?.id ?? `${selection.provider}/${selection.model}`;
}

function validateSettings(settings: Readonly<Record<string, unknown>> | undefined): void {
  const values = settings ?? {};
  const unsupported = Object.keys(values).filter((key) => !SESSION_SETTING_KEYS.has(key));
  if (unsupported.length > 0) {
    throw new Error(`DSH does not support session settings: ${unsupported.join(", ")}`);
  }
  validateSettingTypes(values, "");
}

function selectedPermissionPreset(
  settings: Readonly<Record<string, unknown>>,
  source: BridgeCatalog,
): string | undefined {
  const value = settings[PERMISSION_PRESET_SETTING];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("DSH permissionPreset must be a string");
  if (!source.permissionPresets?.some((preset) => preset.id === value)) {
    throw new Error(`Unknown DSH permission preset: ${value}`);
  }
  return value;
}

/**
 * Preset for a new session. An explicit setting must name a preset this profile
 * still has, but a stored providerOptions snapshot only applies when it still
 * matches: a stale value must not keep an agent unopenable.
 */
function openPermissionPreset(
  config: ProviderSessionConfig,
  source: BridgeCatalog,
): string | undefined {
  const settings = config.settings ?? {};
  if (settings[PERMISSION_PRESET_SETTING] !== undefined)
    return selectedPermissionPreset(settings, source);
  const stored = config.providerOptions?.[PERMISSION_PRESET_SETTING];
  return typeof stored === "string" && source.permissionPresets?.some((preset) => preset.id === stored)
    ? stored
    : undefined;
}

function selectModel(
  source: BridgeCatalog,
  modelId?: string,
  reasoningEffort?: string | null,
): ModelSelection | undefined {
  const requested = source.models.find((candidate) => candidate.id === modelId);
  const advertisedDefault = findModel(source, source.defaultModel);
  const chosen = requested ?? advertisedDefault ?? source.models[0];
  if (!chosen) return undefined;
  // Paseo can fill the default model ID without specifying an effort.
  // A null configure change explicitly restores the adapter's own default.
  let effort = reasoningEffort;
  if (!requested && !chosen.reasoningEfforts?.some((option) => option.id === effort)) {
    effort = undefined;
  }
  if (reasoningEffort !== null && !effort && chosen === advertisedDefault) {
    effort = source.defaultModel?.reasoningEffort;
  }
  return {
    provider: chosen.provider,
    model: chosen.model,
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

// DSH's built-in exit_plan_mode submits one binary review. More complex
// question groups keep the generic UI so that no questions or choices are lost.
function planReview(interaction: InteractionRequest) {
  if (interaction.kind !== "questions" || interaction.questions?.length !== 1) return undefined;
  const question = interaction.questions[0]!;
  const options = question.options;
  if (question.intent?.kind !== "plan-review" || question.multiSelect ||
      !question.detail?.trim() || options?.length !== 2 ||
      options.some((option) => !option.label.trim()) || options[0]!.label === options[1]!.label) {
    return undefined;
  }
  const approve = question.intent.approve;
  if (!options.some((option) => option.label === approve)) return undefined;
  return {
    question,
    text: question.detail,
    approve,
    keepPlanning: options.find((option) => option.label !== approve)!.label,
  };
}

function permissionRequest(interaction: InteractionRequest): ProviderPermissionRequest {
  const plan = planReview(interaction);
  if (plan) {
    return {
      id: interaction.requestId,
      name: "exit_plan_mode",
      kind: "plan",
      title: plan.question.question,
      input: { plan: plan.text },
      detail: { type: "plan", text: plan.text },
      metadata: { planText: plan.text },
      actions: [
        { id: "approve-plan", label: plan.approve, behavior: "allow", variant: "primary", intent: "implement" },
        { id: "keep-planning", label: plan.keepPlanning, behavior: "deny", variant: "secondary", intent: "dismiss" },
      ],
    };
  }
  if (interaction.kind === "questions") {
    const questions = interaction.questions ?? [];
    const headers = questionHeaders(questions);
    return {
      id: interaction.requestId,
      name: "question",
      kind: "question" as const,
      title: "DeepSeek Harness question",
      input: {
        questions: questions.map((question, index) => ({
          question: question.question,
          header: headers[index],
          options: question.options ?? [],
          multiSelect: question.multiSelect ?? false,
          allowOther: true,
        })),
      },
    };
  }
  const mcp = interaction.mcp;
  return {
    id: interaction.requestId,
    ...(mcp ? { mcp } : {}),
    name: interaction.toolName ?? "tool",
    kind: "tool" as const,
    title: interaction.toolName ? `Allow ${interaction.toolName}?` : "Allow tool?",
    description: interaction.reason,
    input: { callId: interaction.callId ?? "" },
    actions: [
      { id: "allow-once", label: "Allow once", behavior: "allow" as const, variant: "primary" as const },
      { id: "reject", label: "Reject", behavior: "deny" as const, variant: "secondary" as const },
    ],
  };
}

/** Older forms key answers by header; newer ones also write the question text into the same object. */
function questionHeaders(questions: QuestionItem[]): string[] {
  const headers = questions.map((question) => question.header ?? question.id);
  const reserved = new Set([...headers, ...questions.map((question) => question.question), "__proto__"]);
  return headers.map((header, index) => {
    const conflicts = questions.some((other, i) => i !== index && (other.question === header || headers[i] === header));
    if (!conflicts && header !== "__proto__") return header;
    let ordinal = index + 1;
    let candidate = `${header} (${ordinal})`;
    while (reserved.has(candidate)) candidate = `${header} (${++ordinal})`;
    reserved.add(candidate);
    return candidate;
  });
}

function questionAnswers(
  questions: QuestionItem[],
  response: Extract<ProviderPermissionResponse, { behavior: "allow" }>,
): QuestionAnswer[] {
  const answers = objectValue(response.updatedInput?.answers);
  const headers = questionHeaders(questions);
  return questions.map((question, index) => {
    const raw = answers?.[headers[index]];
    if (typeof raw !== "string" || raw.length === 0) return { id: question.id, selected: [] };
    const labels = (question.options ?? []).map((option) => option.label);
    if (!question.multiSelect) {
      return labels.includes(raw)
        ? { id: question.id, selected: [raw] }
        : { id: question.id, selected: [], custom: raw };
    }
    // Paseo joins checked labels and the optional typed answer with ", ".
    // Match complete labels (longest first), keeping the remaining text intact.
    const candidates = labels.filter(Boolean).sort((left, right) => right.length - left.length);
    const selected: string[] = [];
    let custom = raw;
    while (custom.length > 0) {
      const label = candidates.find((value) =>
        !selected.includes(value) && (custom === value || custom.startsWith(`${value}, `)));
      if (label === undefined) break;
      selected.push(label);
      custom = custom === label ? "" : custom.slice(label.length + 2);
    }
    return {
      id: question.id,
      selected,
      ...(custom ? { custom } : {}),
    };
  });
}

function startTurn(
  session: SessionState,
  turnId: string,
  emit: (event: ProviderEvent) => void,
  measure = true,
  preserveCancel = false,
): void {
  session.activeTurnId = turnId;
  if (!preserveCancel) session.cancelRequest = null;
  if (measure) beginTurnMeasurement(session, Date.now());
  emit({ type: "session.turn", sessionId: session.paseoId, turnId, state: "started" });
}

/** Keep the earliest clock for this turn: DSH's event time beats the RPC return. */
function beginTurnMeasurement(session: SessionState, startedAt: number): void {
  if (session.turnMeasurement) return;
  const model = currentModelLabel(session);
  const baseline = session.usageBaselineKnown ? session.lastUsage : undefined;
  session.turnMeasurement = {
    startedAt,
    baselinePending: !session.usageBaselineKnown,
    ...(baseline ? { usageAtStart: baseline } : {}),
    ...(model ? { model } : {}),
  };
}

function measureTurn(
  session: SessionState,
  endedAt: number,
): readonly ProviderMetric[] | undefined {
  const measurement = session.turnMeasurement;
  if (!measurement) return undefined;
  const start = measurement.usageAtStart;
  const current = session.lastUsage;
  const inputTokens = measurement.baselinePending
    ? undefined
    : usageDelta(start, start?.inputTokens, current?.inputTokens);
  const cachedInputTokens = measurement.baselinePending
    ? undefined
    : usageDelta(start, start?.cachedInputTokens, current?.cachedInputTokens);
  const cacheWriteTokens = measurement.baselinePending
    ? undefined
    : usageDelta(start, start?.cacheWriteTokens, current?.cacheWriteTokens);
  const outputTokens = measurement.baselinePending
    ? undefined
    : usageDelta(start, start?.outputTokens, current?.outputTokens);
  return turnMetrics({
    model: measurement.model,
    elapsedMs: Math.max(0, endedAt - measurement.startedAt),
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
  });
}

/**
 * A turn's share of a cumulative counter. No starting snapshot means the
 * session began from zero; a snapshot missing this bucket cannot answer without
 * claiming the whole history, so the row is left out.
 */
function usageDelta(
  baseline: BridgeUsage | undefined,
  before: number | undefined,
  after: number | undefined,
): number | undefined {
  if (after === undefined) return undefined;
  if (!baseline) return after;
  if (before === undefined) return undefined;
  return Math.max(0, after - before);
}

function finishTurn(
  session: SessionState,
  terminal: TerminalReport,
  emit: (event: ProviderEvent) => void,
): void {
  const turnId = session.activeTurnId;
  if (!turnId) return;
  // Metrics are measured when DSH reports the end, not when a deferred report
  // finally reaches Paseo; a turn without that observation has no metrics.
  endRootTurn(session, turnId, terminal, emit, {
    countTurn: true,
    defaultErrorMessage: "DSH turn failed",
  });
}

/** Ends a command turn that has no DSH turn behind it: no footer metrics or Turns count. */
function finishCommandTurn(
  session: SessionState,
  terminal: TurnTerminal,
  emit: (event: ProviderEvent) => void,
): void {
  const turnId = session.activeTurnId;
  if (!turnId) return;
  endRootTurn(session, turnId, terminal, emit, {
    countTurn: false,
    defaultErrorMessage: "DSH command failed",
  });
}

function endRootTurn(
  session: SessionState,
  turnId: string,
  terminal: TerminalReport,
  emit: (event: ProviderEvent) => void,
  options: { countTurn: boolean; defaultErrorMessage: string },
): void {
  emit({
    type: "session.turn",
    sessionId: session.paseoId,
    turnId,
    state: terminal.state,
    ...(terminal.state === "failed"
      ? { error: terminal.error ?? { message: options.defaultErrorMessage } }
      : {}),
    ...(terminal.metrics?.length ? { metrics: terminal.metrics } : {}),
  });
  session.activeTurnId = null;
  session.cancelRequest = null;
  session.turnMeasurement = undefined;
  if (options.countTurn) {
    if (terminal.state === "completed") session.turnsCompleted += 1;
    emitSessionMetrics(session, emit);
  }
  void refreshCommands(session, emit);
}

/** Replace the session-wide rows after a turn or when a stored session opens. */
function emitSessionMetrics(session: SessionState, emit: (event: ProviderEvent) => void): void {
  if (!session.metricsEnabled || !session.ready || session.closed) return;
  const usage = session.lastUsage;
  if (session.turnsCompleted === 0 && !usage) return;
  const metrics = sessionMetrics({
    turns: session.turnsCompleted,
    inputTokens: usage?.inputTokens,
    cachedInputTokens: usage?.cachedInputTokens,
    cacheWriteTokens: usage?.cacheWriteTokens,
    outputTokens: usage?.outputTokens,
  });
  if (metrics.length === 0) return;
  const signature = JSON.stringify(metrics);
  if (signature === session.lastSessionMetrics) return;
  session.lastSessionMetrics = signature;
  emit({ type: "session.metrics", sessionId: session.paseoId, metrics });
}

function eventTime(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  return Date.now();
}

function countCompletedTurns(events: readonly DshSessionEvent[]): number {
  // A snapshot can repeat a turn's events; count each recorded turn once.
  const completed = new Set<number | string>();
  let unnumbered = 0;
  for (const event of events) {
    if (event.type !== "turn/end") continue;
    if (classifyTurnEnd(event.data).state !== "completed") continue;
    const turn = event.data.turn;
    if (typeof turn === "number" || typeof turn === "string") completed.add(turn);
    else unnumbered += 1;
  }
  return completed.size + unnumbered;
}

/** Attach footer metrics only to a completed turn, measured at the end it reports. */
function terminalReport(
  session: SessionState,
  terminal: TurnTerminal,
  endedAt: number,
): TerminalReport {
  return {
    ...terminal,
    ...(terminal.state === "completed"
      ? { metrics: measureTurn(session, endedAt) }
      : {}),
  };
}

/** A baseline needs measured tokens; an all-zero warm-up fold says nothing. */
function hasTokenTotals(usage: BridgeUsage): boolean {
  return (
    usage.inputTokens !== undefined &&
    usage.outputTokens !== undefined &&
    (usage.inputTokens > 0 ||
      (usage.cachedInputTokens ?? 0) > 0 ||
      (usage.cacheWriteTokens ?? 0) > 0 ||
      usage.outputTokens > 0)
  );
}

/** Paseo's usage schema has no cache-write field; keep it inside the plugin. */
function paseoUsage(usage: BridgeUsage): ProviderUsage {
  return {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.contextWindowUsedTokens !== undefined
      ? { contextWindowUsedTokens: usage.contextWindowUsedTokens }
      : {}),
    ...(usage.contextWindowMaxTokens !== undefined
      ? { contextWindowMaxTokens: usage.contextWindowMaxTokens }
      : {}),
  };
}

function currentModelLabel(session: SessionState): string | undefined {
  const source = session.bridge.initialized.catalog;
  const selected = modelId(source, session.open.model) ?? session.config.model;
  if (!selected) return session.open.model?.model;
  return catalog(source).models.find((model) => model.id === selected)?.label ?? selected;
}

function persistence(sessionId: string) {
  return { version: 1, data: { dshSessionId: sessionId } } as const;
}

function persistenceId(
  value: Extract<ProviderInput, { type: "session.open" }>["persistence"],
): string | undefined {
  if (!value) return undefined;
  if (value.version !== 1) throw new Error(`Unsupported DSH persistence version ${value.version}`);
  const data = objectValue(value.data);
  const id = data?.dshSessionId;
  if (typeof id !== "string" || !id) throw new Error("Invalid DSH persistence handle");
  return id;
}

function enqueue(session: SessionState, operation: () => Promise<void>): Promise<void> {
  session.lane = session.lane.then(operation, operation);
  return session.lane;
}

function requireSession(sessions: Map<string, SessionState>, sessionId: string): SessionState {
  const session = sessions.get(sessionId);
  if (!session) throw new Error(`Unknown session: ${sessionId}`);
  return session;
}

function failInput(input: ProviderInput, error: unknown, emit: (event: ProviderEvent) => void): void {
  if (input.type === "session.prompt") {
    emitPromptFailure(input, errorMessage(error), emit);
  } else if ("requestId" in input) {
    emit({
      type: "request.failed",
      requestId: input.requestId,
      error: { message: errorMessage(error) },
    });
  }
}

function emitPromptResult(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  result: Extract<ProviderEvent, { type: "session.prompt_result" }>["result"],
  emit: (event: ProviderEvent) => void,
): void {
  emit({
    type: "session.prompt_result",
    sessionId: input.sessionId,
    clientMessageId: input.prompt.clientMessageId,
    result,
  });
}

function emitPromptFailure(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  message: string,
  emit: (event: ProviderEvent) => void,
): void {
  emitPromptResult(input, { type: "failed", error: { message } }, emit);
}

function nullableChange(value: string | null | undefined, current: string | undefined): string | undefined {
  return value === null ? undefined : value ?? current;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timestamp(value: number): string {
  return new Date(value < 10_000_000_000 ? value * 1_000 : value).toISOString();
}
