import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { BridgeJobOutputSlice, BridgeJobSummary } from "../shared/bridge-protocol.js";
import {
  isBackgroundJobActive,
  MAX_JOB_OUTPUT_PREVIEW_BYTES,
  type AgentJobOutputEvent,
  type AgentJobsRosterEvent,
  type AgentJobsSummariesEvent,
  type AgentJobsSummary,
  type BackgroundJobItem,
  type StopAgentJobResult,
} from "../shared/background-jobs.js";
import type { DshBridge } from "./bridge-client.js";

const DEFAULT_OUTPUT_POLL_MS = 250;
const OUTPUT_GAP_MARKER = "\n… [output truncated] …\n";
const NEWLINE_ALIGN_WINDOW = 256;

export interface ObservedJobSession {
  readonly runtimeId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly nativeSessionId: string;
  readonly bridge: DshBridge;
}

export interface SessionJobsObserver {
  onSessionOpened(session: ObservedJobSession): void;
  onSessionJobs(runtimeId: string, jobs: readonly BridgeJobSummary[]): void;
  onSessionClosed(runtimeId: string): void;
}

interface TrackedRuntime {
  readonly runtimeId: string;
  readonly agentId: string;
  readonly workspaceId?: string;
  readonly nativeSessionId: string;
  readonly bridge: DshBridge;
  supported: boolean;
  jobs: BackgroundJobItem[];
  revision: number;
  closed: boolean;
}

type SnapshotPusher<Event> = (event: Event) => void;

export interface BackgroundJobsHubOptions {
  readonly outputPollMs?: number;
  readonly maxOutputBytes?: number;
}

export interface BackgroundJobsHub extends SessionJobsObserver {
  subscribeSummaries(
    context: Pick<PluginSubscriptionContext<AgentJobsSummariesEvent>, "push" | "signal">,
  ): void;
  subscribeAgentJobs(
    input: { agentId: string },
    context: Pick<PluginSubscriptionContext<AgentJobsRosterEvent>, "push" | "signal">,
  ): void;
  subscribeJobOutput(
    input: { agentId: string; runtimeId: string; jobId: string },
    context: Pick<PluginSubscriptionContext<AgentJobOutputEvent>, "push" | "signal">,
  ): void;
  stopJob(input: {
    agentId: string;
    runtimeId: string;
    jobId: string;
  }): Promise<StopAgentJobResult>;
  dispose(): void;
}

function toBackgroundJobItem(job: BridgeJobSummary): BackgroundJobItem {
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ownerKind: job.ownerKind,
    ...(job.ownerSessionId !== undefined ? { ownerSessionId: job.ownerSessionId } : {}),
    ...(job.ownerLabel !== undefined ? { ownerLabel: job.ownerLabel } : {}),
    ...(job.progress !== undefined ? { progress: job.progress } : {}),
    ...(job.detail !== undefined ? { detail: job.detail } : {}),
    startedAt: job.startedAt,
    ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    outputTotalBytes: job.outputTotalBytes,
    outputEarliestBytes: job.outputEarliestBytes,
    canReadOutput: job.canReadOutput,
    canStop: job.canStop,
  };
}

/**
 * Latest-wins snapshot pusher: keeps at most one in-flight `push` and one
 * pending full-state snapshot so a slow subscriber never accumulates unbounded
 * intermediate snapshots, while deferring the initial send past synchronous
 * subscription registration.
 */
function createSnapshotPusher<Event>(
  context: Pick<PluginSubscriptionContext<Event>, "push" | "signal">,
): SnapshotPusher<Event> {
  let scheduled = false;
  let hasPending = false;
  let pending!: Event;

  const drain = async (): Promise<void> => {
    try {
      while (hasPending && !context.signal.aborted) {
        const next = pending;
        hasPending = false;
        await context.push(next);
      }
    } catch {
      hasPending = false;
    } finally {
      scheduled = false;
      if (hasPending && !context.signal.aborted) {
        scheduled = true;
        void Promise.resolve().then(drain);
      }
    }
  };

  return (event: Event) => {
    if (context.signal.aborted) return;
    pending = event;
    hasPending = true;
    if (scheduled) return;
    scheduled = true;
    void Promise.resolve().then(drain);
  };
}

/**
 * Append one non-consuming `readAt` slice onto a UTF-8 byte-bounded tail preview.
 * Advances past UTF-8 continuation bytes when trimming so multi-byte characters
 * are never split, and aligns to a nearby newline when possible.
 */
export function applyOutputSlice(
  current: { text: string; truncatedHead: boolean },
  slice: BridgeJobOutputSlice,
  maxBytes: number,
): { text: string; truncatedHead: boolean } {
  let text = current.text;
  let truncatedHead = current.truncatedHead;

  const appendGapMarker = () => {
    truncatedHead = true;
    if (text.length > 0 && !text.endsWith(OUTPUT_GAP_MARKER)) {
      text += OUTPUT_GAP_MARKER;
    }
  };

  if (slice.lossy) appendGapMarker();
  for (const chunk of slice.chunks) {
    if (chunk.gapBefore === true) appendGapMarker();
    text += chunk.text;
  }

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    truncatedHead = true;
    const encoded = Buffer.from(text, "utf8");
    let start = Math.max(0, encoded.length - maxBytes);
    while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) {
      start += 1;
    }
    const tail = encoded.subarray(start).toString("utf8");
    const newlineIndex = tail.indexOf("\n");
    text =
      newlineIndex >= 0 && newlineIndex < NEWLINE_ALIGN_WINDOW
        ? tail.slice(newlineIndex + 1)
        : tail;
  }
  return { text, truncatedHead };
}

export function createBackgroundJobsHub(
  options: BackgroundJobsHubOptions = {},
): BackgroundJobsHub {
  const outputPollMs = options.outputPollMs ?? DEFAULT_OUTPUT_POLL_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_JOB_OUTPUT_PREVIEW_BYTES;

  const byRuntime = new Map<string, TrackedRuntime>();
  const runtimeByAgent = new Map<string, string>();
  const summarySubscribers = new Set<SnapshotPusher<AgentJobsSummariesEvent>>();
  const agentSubscribers = new Map<string, Set<SnapshotPusher<AgentJobsRosterEvent>>>();
  const outputWakers = new Map<string, Set<() => void>>();
  let lastSummariesSignature = "";
  let disposed = false;

  const activeRuntimeForAgent = (agentId: string): TrackedRuntime | undefined => {
    const runtimeId = runtimeByAgent.get(agentId);
    if (!runtimeId) return undefined;
    const runtime = byRuntime.get(runtimeId);
    return runtime && !runtime.closed ? runtime : undefined;
  };

  const buildSummaries = (): AgentJobsSummary[] => {
    const summaries: AgentJobsSummary[] = [];
    for (const [agentId, runtimeId] of runtimeByAgent.entries()) {
      const runtime = byRuntime.get(runtimeId);
      if (!runtime || runtime.closed || !runtime.supported) continue;
      let activeCount = 0;
      for (const job of runtime.jobs) {
        if (isBackgroundJobActive(job.status)) activeCount += 1;
      }
      summaries.push({
        agentId,
        ...(runtime.workspaceId !== undefined ? { workspaceId: runtime.workspaceId } : {}),
        runtimeId: runtime.runtimeId,
        activeCount,
        totalCount: runtime.jobs.length,
      });
    }
    summaries.sort((left, right) => left.agentId.localeCompare(right.agentId));
    return summaries;
  };

  const buildRoster = (agentId: string): AgentJobsRosterEvent => {
    const runtime = activeRuntimeForAgent(agentId);
    if (!runtime) return { state: "inactive" };
    return {
      state: "ready",
      runtimeId: runtime.runtimeId,
      supported: runtime.supported,
      jobs: runtime.jobs,
    };
  };

  const broadcastSummaries = (): void => {
    const summaries = buildSummaries();
    const signature = JSON.stringify(summaries);
    if (signature === lastSummariesSignature) return;
    lastSummariesSignature = signature;
    const event: AgentJobsSummariesEvent = { summaries };
    for (const send of summarySubscribers) {
      send(event);
    }
  };

  const broadcastAgent = (agentId: string): void => {
    const subscribers = agentSubscribers.get(agentId);
    if (!subscribers || subscribers.size === 0) return;
    const event = buildRoster(agentId);
    for (const send of subscribers) {
      send(event);
    }
  };

  const wakeOutputReaders = (runtimeId: string): void => {
    const wakers = outputWakers.get(runtimeId);
    if (!wakers) return;
    for (const wake of [...wakers]) wake();
  };

  const addOutputWaker = (runtimeId: string, wake: () => void): (() => void) => {
    let target = outputWakers.get(runtimeId);
    if (!target) {
      target = new Set();
      outputWakers.set(runtimeId, target);
    }
    target.add(wake);
    return () => {
      target.delete(wake);
      if (outputWakers.get(runtimeId) === target && target.size === 0) {
        outputWakers.delete(runtimeId);
      }
    };
  };

  return {
    onSessionOpened(session) {
      if (disposed) return;
      const previousRuntimeId = runtimeByAgent.get(session.agentId);
      const runtime: TrackedRuntime = {
        runtimeId: session.runtimeId,
        agentId: session.agentId,
        ...(session.workspaceId !== undefined ? { workspaceId: session.workspaceId } : {}),
        nativeSessionId: session.nativeSessionId,
        bridge: session.bridge,
        supported: true,
        jobs: [],
        revision: 0,
        closed: false,
      };
      byRuntime.set(runtime.runtimeId, runtime);
      runtimeByAgent.set(runtime.agentId, runtime.runtimeId);
      if (previousRuntimeId && previousRuntimeId !== runtime.runtimeId) {
        wakeOutputReaders(previousRuntimeId);
      }
      broadcastSummaries();
      broadcastAgent(runtime.agentId);

      const initialRevision = runtime.revision;
      void runtime.bridge
        .request("session.jobs.list", { sessionId: runtime.nativeSessionId })
        .then((result) => {
          if (disposed || runtime.closed || runtime.revision !== initialRevision) return;
          runtime.supported = result.supported;
          runtime.jobs = result.jobs.map(toBackgroundJobItem);
          runtime.revision += 1;
          if (runtimeByAgent.get(runtime.agentId) === runtime.runtimeId) {
            broadcastSummaries();
            broadcastAgent(runtime.agentId);
          }
          wakeOutputReaders(runtime.runtimeId);
        })
        .catch(() => {
          // A bridge that closes during startup or lacks the method degrades cleanly.
        });
    },

    onSessionJobs(runtimeId, jobs) {
      if (disposed) return;
      const runtime = byRuntime.get(runtimeId);
      if (!runtime || runtime.closed) return;
      runtime.supported = true;
      runtime.jobs = jobs.map(toBackgroundJobItem);
      runtime.revision += 1;
      if (runtimeByAgent.get(runtime.agentId) === runtime.runtimeId) {
        broadcastSummaries();
        broadcastAgent(runtime.agentId);
      }
      wakeOutputReaders(runtime.runtimeId);
    },

    onSessionClosed(runtimeId) {
      const runtime = byRuntime.get(runtimeId);
      if (!runtime) return;
      runtime.closed = true;
      byRuntime.delete(runtimeId);
      // Compare-and-delete so closing an older runtime never clears a reopened one.
      if (runtimeByAgent.get(runtime.agentId) === runtimeId) {
        runtimeByAgent.delete(runtime.agentId);
        broadcastSummaries();
        broadcastAgent(runtime.agentId);
      }
      wakeOutputReaders(runtimeId);
    },

    subscribeSummaries(context) {
      if (disposed || context.signal.aborted) return;
      const send = createSnapshotPusher(context);
      summarySubscribers.add(send);
      context.signal.addEventListener(
        "abort",
        () => {
          summarySubscribers.delete(send);
        },
        { once: true },
      );
      send({ summaries: buildSummaries() });
    },

    subscribeAgentJobs(input, context) {
      if (disposed || context.signal.aborted) return;
      const send = createSnapshotPusher(context);
      let target = agentSubscribers.get(input.agentId);
      if (!target) {
        target = new Set();
        agentSubscribers.set(input.agentId, target);
      }
      target.add(send);
      context.signal.addEventListener(
        "abort",
        () => {
          target.delete(send);
          if (agentSubscribers.get(input.agentId) === target && target.size === 0) {
            agentSubscribers.delete(input.agentId);
          }
        },
        { once: true },
      );
      send(buildRoster(input.agentId));
    },

    subscribeJobOutput(input, context) {
      if (disposed || context.signal.aborted) return;
      const send = createSnapshotPusher(context);
      let wakeTimer: ReturnType<typeof setTimeout> | undefined;
      let wakeResolve: (() => void) | undefined;

      const wake = () => {
        if (wakeTimer) {
          clearTimeout(wakeTimer);
          wakeTimer = undefined;
        }
        const resolve = wakeResolve;
        wakeResolve = undefined;
        resolve?.();
      };

      const detachWaker = addOutputWaker(input.runtimeId, wake);
      const onAbort = () => {
        detachWaker();
        wake();
      };
      context.signal.addEventListener("abort", onAbort, { once: true });

      const waitNext = (): Promise<void> =>
        new Promise((resolve) => {
          if (disposed || context.signal.aborted) {
            resolve();
            return;
          }
          wakeResolve = resolve;
          wakeTimer = setTimeout(() => {
            wakeTimer = undefined;
            wakeResolve = undefined;
            resolve();
          }, outputPollMs);
          wakeTimer.unref?.();
        });

      const runLoop = async (): Promise<void> => {
        let preview = { text: "", truncatedHead: false };
        let initializedOffset = false;
        let fromByte = 0;
        let lastTotalBytes = 0;
        let settledStalls = 0;
        let lastSignature = "";

        const emit = (event: AgentJobOutputEvent): void => {
          const signature = JSON.stringify(event);
          if (signature === lastSignature) return;
          lastSignature = signature;
          send(event);
        };

        const emitMissing = (): void => {
          emit({
            type: "snapshot",
            text: preview.text,
            truncatedHead: preview.truncatedHead,
            totalBytes: Math.max(lastTotalBytes, fromByte),
            missing: true,
          });
        };

        try {
          while (!disposed && !context.signal.aborted) {
            const runtime = activeRuntimeForAgent(input.agentId);
            if (!runtime || runtime.runtimeId !== input.runtimeId) {
              emitMissing();
              return;
            }
            if (!initializedOffset) {
              initializedOffset = true;
              const known = runtime.jobs.find((job) => job.id === input.jobId);
              if (known) {
                lastTotalBytes = known.outputTotalBytes;
                if (known.outputTotalBytes > maxOutputBytes) {
                  fromByte = Math.max(
                    known.outputEarliestBytes,
                    known.outputTotalBytes - maxOutputBytes,
                  );
                  preview.truncatedHead = true;
                } else {
                  fromByte = known.outputEarliestBytes;
                  if (known.outputEarliestBytes > 0) {
                    preview.truncatedHead = true;
                  }
                }
              }
            }

            const previousFromByte = fromByte;
            let slice: BridgeJobOutputSlice;
            try {
              slice = await runtime.bridge.request("session.jobs.output", {
                sessionId: runtime.nativeSessionId,
                jobId: input.jobId,
                fromByte,
              });
            } catch {
              if (disposed || context.signal.aborted) return;
              emitMissing();
              return;
            }

            if (disposed || context.signal.aborted) return;
            if (activeRuntimeForAgent(input.agentId) !== runtime) {
              emitMissing();
              return;
            }
            preview = applyOutputSlice(preview, slice, maxOutputBytes);
            fromByte = slice.nextByte;

            if (!slice.job) {
              emitMissing();
              return;
            }

            lastTotalBytes = Math.max(lastTotalBytes, fromByte, slice.job.outputTotalBytes);
            emit({
              type: "snapshot",
              text: preview.text,
              truncatedHead: preview.truncatedHead,
              totalBytes: lastTotalBytes,
              status: slice.job.status,
              missing: false,
            });

            if (!slice.job.canReadOutput) return;
            if (!isBackgroundJobActive(slice.job.status)) {
              if (fromByte >= slice.job.outputTotalBytes) return;
              if (fromByte <= previousFromByte && slice.chunks.length === 0) {
                settledStalls += 1;
                if (settledStalls >= 2) return;
              } else {
                settledStalls = 0;
              }
            }
            await waitNext();
          }
        } finally {
          context.signal.removeEventListener("abort", onAbort);
          detachWaker();
          if (wakeTimer) {
            clearTimeout(wakeTimer);
            wakeTimer = undefined;
          }
        }
      };

      void runLoop();
    },

    async stopJob(input): Promise<StopAgentJobResult> {
      if (disposed) return { outcome: "stale-session" };
      const runtime = activeRuntimeForAgent(input.agentId);
      if (!runtime || runtime.runtimeId !== input.runtimeId) {
        return { outcome: "stale-session" };
      }
      const result = await runtime.bridge.request("session.jobs.kill", {
        sessionId: runtime.nativeSessionId,
        jobId: input.jobId,
      });
      return { outcome: result.outcome };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const runtime of byRuntime.values()) {
        runtime.closed = true;
      }
      for (const wakers of [...outputWakers.values()]) {
        for (const wake of [...wakers]) wake();
      }
      byRuntime.clear();
      runtimeByAgent.clear();
      summarySubscribers.clear();
      agentSubscribers.clear();
      outputWakers.clear();
    },
  };
}
