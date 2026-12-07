import {
  isBackgroundJobActive,
  type AgentJobsSummary,
  type BackgroundJobStatus,
} from "../shared/background-jobs.js";

export interface PillButtonRegistration {
  update(patch: { title?: string; label?: string; visible?: boolean }): void;
  remove(): void;
}

export interface PillHostAdapter {
  addPill(input: {
    id: string;
    workspaceId: string;
    agentId: string;
    title: string;
    label: string;
    visible: boolean;
  }): PillButtonRegistration;
  resolveWorkspaceId(agentId: string): Promise<string | undefined>;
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
 * - Registers once per `(workspaceId, agentId)` and only patches `title`, `label`, `visible`
 *   so Paseo 0.16–0.19 never closes an open popover on count updates.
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
        existing.registration.update({
          title: "Jobs",
          label,
          visible,
        });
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

    const registration = host.addPill({
      id: "dsh-jobs",
      workspaceId,
      agentId,
      title: "Jobs",
      label,
      visible,
    });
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
        latestSummaries.set(summary.agentId, summary);
        syncPill(summary.agentId);
      }
      for (const agentId of [...latestSummaries.keys()]) {
        if (!incoming.has(agentId)) {
          latestSummaries.delete(agentId);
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
