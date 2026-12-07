import {
  isBackgroundJobActive,
  type AgentJobsSummary,
  type BackgroundJobItem,
  type BackgroundJobStatus,
} from "../shared/background-jobs.js";

/** Registered Paseo composer pill ID (`addComposerPill`, lowercase slug required by Paseo). */
export const JOBS_PILL_ID = "dsh-jobs";

/** Registered Paseo agent panel ID (`addAgentPanel`, lowercase slug required by Paseo). */
export const JOBS_PANEL_ID = "dsh-job";

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface SelectedJobSelection {
  readonly jobId: string;
  /** Paseo runtime generation that produced `jobId`; omitted by legacy callers. */
  readonly runtimeId?: string;
}

export interface SelectedJobStore {
  select(agentId: string, jobId: string, runtimeId?: string): void;
  get(agentId: string): string | undefined;
  getSelection(agentId: string): SelectedJobSelection | undefined;
  subscribe(agentId: string, listener: () => void): () => void;
  clear(agentId: string): void;
  clearAll(): void;
}

/**
 * Per-agent selected job store shared between the composer popover and the
 * resident `dsh-job` panel. Carries the chosen `jobId` on Paseo 0.16–0.19
 * (where panel open APIs do not accept custom `jobId` params) and keeps an
 * already-open panel responsive across popover switches on Paseo 0.20+.
 */
export function createSelectedJobStore(): SelectedJobStore {
  const entries = new Map<string, SelectedJobSelection>();
  const listenersByAgent = new Map<string, Set<() => void>>();

  const notify = (agentId: string): void => {
    const listeners = listenersByAgent.get(agentId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  return {
    select(agentId, jobId, runtimeId) {
      const normalizedAgent = trimNonEmpty(agentId);
      const normalizedJob = trimNonEmpty(jobId);
      if (!normalizedAgent || !normalizedJob) return;
      const normalizedRuntime = trimNonEmpty(runtimeId);
      const previous = entries.get(normalizedAgent);
      if (previous?.jobId === normalizedJob && previous.runtimeId === normalizedRuntime) {
        return;
      }
      entries.set(normalizedAgent, {
        jobId: normalizedJob,
        ...(normalizedRuntime !== undefined ? { runtimeId: normalizedRuntime } : {}),
      });
      notify(normalizedAgent);
    },
    get(agentId) {
      return entries.get(agentId.trim())?.jobId;
    },
    getSelection(agentId) {
      return entries.get(agentId.trim());
    },
    subscribe(agentId, listener) {
      const normalizedAgent = trimNonEmpty(agentId);
      if (!normalizedAgent) return () => undefined;
      let set = listenersByAgent.get(normalizedAgent);
      if (!set) {
        set = new Set();
        listenersByAgent.set(normalizedAgent, set);
      }
      const entry = () => listener();
      set.add(entry);
      return () => {
        if (!set.delete(entry)) return;
        if (set.size === 0) listenersByAgent.delete(normalizedAgent);
      };
    },
    clear(agentId) {
      const normalizedAgent = agentId.trim();
      if (!entries.delete(normalizedAgent)) return;
      notify(normalizedAgent);
    },
    clearAll() {
      const affected = [...entries.keys()];
      entries.clear();
      for (const agentId of affected) {
        notify(agentId);
      }
    },
  };
}

/**
 * Drops a stored selection that belongs to an older DSH runtime. Legacy entries without a
 * runtime id stay usable, and the early empty-runtime render does not drop a fresh selection.
 */
export function fenceStoreJobForRuntime(
  selection: SelectedJobSelection | undefined,
  runtimeId: string | undefined,
): string | undefined {
  if (!selection) return undefined;
  const liveRuntime = trimNonEmpty(runtimeId);
  if (selection.runtimeId && liveRuntime && selection.runtimeId !== liveRuntime) {
    return undefined;
  }
  return selection.jobId;
}

export interface PersistedJobTabState {
  readonly jobId?: string;
  readonly appliedRevision?: number;
  /** Paseo runtime generation that owns `jobId`; DSH reuses job ids across runtimes. */
  readonly runtimeId?: string;
}

export function jobTabStatesEqual(
  left: PersistedJobTabState,
  right: PersistedJobTabState,
): boolean {
  return (
    left.jobId === right.jobId &&
    left.appliedRevision === right.appliedRevision &&
    left.runtimeId === right.runtimeId
  );
}

export function readJobTabState(raw: unknown): PersistedJobTabState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const jobId = trimNonEmpty(record.jobId);
  const appliedRevision =
    typeof record.appliedRevision === "number" && Number.isFinite(record.appliedRevision)
      ? record.appliedRevision
      : undefined;
  const runtimeId = trimNonEmpty(record.runtimeId);
  return {
    ...(jobId !== undefined ? { jobId } : {}),
    ...(appliedRevision !== undefined ? { appliedRevision } : {}),
    ...(runtimeId !== undefined ? { runtimeId } : {}),
  };
}

/**
 * Resolves the preferred `jobId` for a `dsh-job` panel instance:
 * - When `tabState.runtimeId` differs from the live roster's `runtimeId`, the persisted selection
 *   belongs to a previous DSH runtime and is ignored; DSH reuses job ids, so the panel falls back
 *   to the in-memory store (written by the popover before opening) or the live roster.
 * - When the host supplies an explicit `paramJobId` at a finite `revision` that is newer than
 *   `tabState.appliedRevision` (including brand-new tabs where `appliedRevision` is undefined),
 *   `paramJobId` wins so a freshly opened or retargeted tab overrides stale store entries.
 * - When `revision < tabState.appliedRevision` (Paseo 0.20 resets the in-memory `revision`
 *   counter to `0` across app reloads while preserving `tab.state`), keep the user's saved
 *   selection and signal `rebaseRevision: true` so the panel rebases `appliedRevision` to the
 *   reloaded `revision` (allowing the next `0 -> 1` retarget to take effect).
 */
export function resolvePanelJobSelection(input: {
  paramJobId: string | undefined;
  revision: number;
  storeJobId: string | undefined;
  tabState: PersistedJobTabState;
  runtimeId?: string;
}): {
  readonly jobId: string | undefined;
  readonly applyParam: boolean;
  readonly rebaseRevision: boolean;
  readonly staleRuntime: boolean;
} {
  const paramJobId = trimNonEmpty(input.paramJobId);
  const storeJobId = trimNonEmpty(input.storeJobId);
  const liveRuntimeId = trimNonEmpty(input.runtimeId);
  const staleRuntime = Boolean(
    liveRuntimeId &&
      input.tabState.runtimeId &&
      input.tabState.runtimeId !== liveRuntimeId,
  );
  if (staleRuntime) {
    return { jobId: storeJobId, applyParam: false, rebaseRevision: false, staleRuntime: true };
  }
  const tabJobId = trimNonEmpty(input.tabState.jobId);
  const finiteRevision = Number.isFinite(input.revision);
  const appliedRevision = input.tabState.appliedRevision;
  // Once a tab has an applied revision, a bare `params.jobId` is the tab's original hint, not a
  // new retarget; a retarget always advances `revision` and is handled by `applyParam`.
  const fallbackJobId =
    storeJobId ?? tabJobId ?? (appliedRevision === undefined ? paramJobId : undefined);

  if (paramJobId && finiteRevision) {
    if (appliedRevision === undefined || input.revision > appliedRevision) {
      return {
        jobId: paramJobId,
        applyParam: true,
        rebaseRevision: false,
        staleRuntime: false,
      };
    }
    if (input.revision < appliedRevision) {
      return {
        jobId: fallbackJobId,
        applyParam: false,
        rebaseRevision: true,
        staleRuntime: false,
      };
    }
  }
  return {
    jobId: fallbackJobId,
    applyParam: false,
    rebaseRevision: false,
    staleRuntime: false,
  };
}

/**
 * Chooses the job to show: an exact match, else the first active job, else the most recently
 * finished job (`finishedAt`, or `startedAt` before a finish timestamp arrives).
 */
export function pickSelectedJob(
  jobs: readonly BackgroundJobItem[],
  preferredJobId: string | undefined,
): BackgroundJobItem | undefined {
  if (preferredJobId) {
    const exact = jobs.find((job) => job.id === preferredJobId);
    if (exact) return exact;
  }
  const active = jobs.find((job) => isBackgroundJobActive(job.status));
  if (active) return active;
  let newest: BackgroundJobItem | undefined;
  for (const job of jobs) {
    if (!newest) {
      newest = job;
      continue;
    }
    const jobEnd = job.finishedAt ?? job.startedAt;
    const newestEnd = newest.finishedAt ?? newest.startedAt;
    if (jobEnd > newestEnd) newest = job;
  }
  return newest;
}

export function planStaleRuntimeTabState(input: {
  jobs: readonly BackgroundJobItem[];
  preferredJobId: string | undefined;
  revision: number;
}): { jobId?: string; appliedRevision: number } {
  const replacement = pickSelectedJob(input.jobs, input.preferredJobId);
  return {
    ...(replacement ? { jobId: replacement.id } : {}),
    appliedRevision: Number.isFinite(input.revision) ? input.revision : 0,
  };
}

export interface PillButtonRegistration {
  update(patch: { label: string; visible: boolean }): void;
  remove(): void;
}

export interface PillHostAdapter {
  addPill(input: {
    workspaceId: string;
    agentId: string;
    label: string;
    visible: boolean;
  }): PillButtonRegistration;
  resolveWorkspaceId(agentId: string): Promise<string | undefined>;
  /** Called when an agent leaves the active summaries or rotates to a new `runtimeId`. */
  onAgentEvicted?: (agentId: string) => void;
}

interface TrackedPill {
  workspaceId: string;
  registration: PillButtonRegistration;
  label: string;
  visible: boolean;
}

export function formatJobsPillLabel(activeCount: number): string {
  if (activeCount <= 0) return "Jobs";
  return activeCount === 1 ? "1 job" : `${activeCount} jobs`;
}

export function shouldShowJobsPill(
  activeCount: number,
  openSurfaces: number,
): boolean {
  return activeCount > 0 || openSurfaces > 0;
}

export function formatJobStatusLabel(status: BackgroundJobStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "stopping":
      return "Stopping";
    case "completed":
      return "Completed";
    case "killed":
      return "Stopped";
    case "failed":
      return "Failed";
  }
}

export function formatJobElapsed(startedAt: number, endAt: number): string {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return "";
  const elapsedSeconds = Math.max(0, Math.floor((endAt - startedAt) / 1_000));
  if (elapsedSeconds < 60) return `${elapsedSeconds}s`;
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function formatJobsHeaderSummary(
  jobs: ReadonlyArray<{ status: BackgroundJobStatus }>,
): string {
  let active = 0;
  let finished = 0;
  for (const job of jobs) {
    if (isBackgroundJobActive(job.status)) active += 1;
    else finished += 1;
  }
  if (active > 0 && finished > 0) return `${active} running · ${finished} finished`;
  if (active > 0) return `${active} running`;
  if (finished > 0) return `${finished} finished`;
  return "Idle";
}

export interface BackgroundJobsPillController {
  applySummaries(summaries: readonly AgentJobsSummary[]): void;
  onPopoverOpen(agentId: string): void;
  onPopoverClose(agentId: string): void;
  dispose(): void;
}

/**
 * Coordinates imperative composer pills across agents:
 * - Registers once per `(workspaceId, agentId)` and only patches `label` and `visible`
 *   so a count update never re-registers (and closes) an open popover.
 * - Keeps the pill visible while the user has its popover open after the last job finishes,
 *   then hides it when the popover unmounts.
 */
export function createBackgroundJobsPillController(
  host: PillHostAdapter,
): BackgroundJobsPillController {
  const pills = new Map<string, TrackedPill>();
  const latestSummaries = new Map<string, AgentJobsSummary>();
  const resolvedWorkspaces = new Map<string, string>();
  const resolvingWorkspaces = new Set<string>();
  const openSurfacesByAgent = new Map<string, number>();
  let disposed = false;

  const syncPill = (agentId: string): void => {
    if (disposed) return;
    const summary = latestSummaries.get(agentId);
    const activeCount = summary?.activeCount ?? 0;
    const openSurfaces = openSurfacesByAgent.get(agentId) ?? 0;
    const label = formatJobsPillLabel(activeCount);
    const visible = shouldShowJobsPill(activeCount, openSurfaces);
    const existing = pills.get(agentId);

    if (summary?.workspaceId) {
      resolvedWorkspaces.set(agentId, summary.workspaceId);
    }

    if (!summary && openSurfaces === 0) {
      if (existing) {
        existing.registration.remove();
        pills.delete(agentId);
      }
      resolvedWorkspaces.delete(agentId);
      return;
    }

    if (existing) {
      if (summary?.workspaceId && summary.workspaceId !== existing.workspaceId) {
        existing.registration.remove();
        pills.delete(agentId);
      } else {
        if (existing.label === label && existing.visible === visible) return;
        existing.label = label;
        existing.visible = visible;
        existing.registration.update({ label, visible });
        return;
      }
    }

    if (!visible) return;
    const workspaceId = summary?.workspaceId ?? resolvedWorkspaces.get(agentId);
    if (!workspaceId) {
      if (resolvingWorkspaces.has(agentId)) return;
      resolvingWorkspaces.add(agentId);
      void host
        .resolveWorkspaceId(agentId)
        .then((found) => {
          resolvingWorkspaces.delete(agentId);
          if (disposed || !found) return;
          if (!latestSummaries.has(agentId) && (openSurfacesByAgent.get(agentId) ?? 0) === 0) {
            return;
          }
          resolvedWorkspaces.set(agentId, found);
          syncPill(agentId);
        })
        .catch(() => {
          resolvingWorkspaces.delete(agentId);
        });
      return;
    }

    const registration = host.addPill({ workspaceId, agentId, label, visible });
    pills.set(agentId, {
      workspaceId,
      registration,
      label,
      visible,
    });
  };

  return {
    applySummaries(summaries) {
      if (disposed) return;
      const incoming = new Set<string>();
      for (const summary of summaries) {
        incoming.add(summary.agentId);
        const previous = latestSummaries.get(summary.agentId);
        latestSummaries.set(summary.agentId, summary);
        if (previous && previous.runtimeId !== summary.runtimeId) {
          host.onAgentEvicted?.(summary.agentId);
        }
        syncPill(summary.agentId);
      }
      for (const agentId of [...latestSummaries.keys()]) {
        if (!incoming.has(agentId)) {
          latestSummaries.delete(agentId);
          host.onAgentEvicted?.(agentId);
          syncPill(agentId);
        }
      }
    },

    onPopoverOpen(agentId) {
      if (disposed) return;
      const next = (openSurfacesByAgent.get(agentId) ?? 0) + 1;
      openSurfacesByAgent.set(agentId, next);
      syncPill(agentId);
    },

    onPopoverClose(agentId) {
      if (disposed) return;
      const current = openSurfacesByAgent.get(agentId) ?? 0;
      if (current <= 1) openSurfacesByAgent.delete(agentId);
      else openSurfacesByAgent.set(agentId, current - 1);
      syncPill(agentId);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of pills.values()) {
        entry.registration.remove();
      }
      pills.clear();
      latestSummaries.clear();
      resolvedWorkspaces.clear();
      resolvingWorkspaces.clear();
      openSurfacesByAgent.clear();
    },
  };
}
