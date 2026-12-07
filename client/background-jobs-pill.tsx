import type {
  PluginAgentPanelContribution,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { z } from "zod";
import {
  JOBS_PILL_ICON,
  watchAgentJobsSummaries,
} from "../shared/background-jobs.js";
import {
  createBackgroundJobsPillController,
  createSelectedJobStore,
  JOBS_PANEL_ID,
  JOBS_PILL_ID,
} from "./background-jobs-model.js";
import { createBackgroundJobPanel } from "./background-jobs-panel.js";
import {
  createBackgroundJobsPopover,
  type OpenJobPanelTarget,
} from "./background-jobs-popover.js";

/**
 * Structural subset of Paseo 0.19+'s `workspaceLayout(workspaceId)` handle so
 * the plugin stays pinned to `@getpaseo/plugin@0.17.3` dev types while using
 * `beside` split placement at runtime when supported.
 */
interface WorkspaceLayoutHandle {
  open(
    target: {
      panelId: string;
      params?: Readonly<Record<string, string | number>>;
    },
    options?: {
      placement?: { type: "beside" };
    },
  ): unknown;
}

type JobPanelContributionWithParams = PluginAgentPanelContribution<PluginText> & {
  params?: z.ZodType;
};

type AgentPanelCleanup = ReturnType<PluginClientContext["addAgentPanel"]>;

type ExtendedPluginClientContext = Omit<PluginClientContext, "addAgentPanel"> & {
  addAgentPanel?: (contribution: JobPanelContributionWithParams) => AgentPanelCleanup;
  workspaceLayout?: (workspaceId: string) => WorkspaceLayoutHandle;
};

const JOB_PANEL_PARAMS_SCHEMA = z.object({
  jobId: z.string().optional(),
});

/**
 * Registers live per-agent `Jobs` composer pills and the resident `dsh-job` log panel
 * on Paseo 0.16+ hosts:
 * - Paseo 0.20+: opens `dsh-job` via `workspaceLayout.open` with `{ agentId, jobId }`
 *   and `{ placement: { type: "beside" } }` (desktop side-by-side split; primary pane on compact touch devices).
 * - Paseo 0.19.x: `workspaceLayout.open` rejects extra `jobId` params under strict `{ agentId }`
 *   validation; retries `{ agentId }` with `{ placement: { type: "beside" } }` while passing `jobId`
 *   through `SelectedJobStore`.
 * - Paseo 0.16–0.18 (or if `workspaceLayout.open` fails): falls back to
 *   `client.openPanel("dsh-job", { workspaceId, agentId, location: "explorer" })`.
 * - Paseo 0.11–0.15 (where `client.subscribe` is absent): returns a no-op cleanup.
 */
export function registerBackgroundJobsPills(
  client: PluginClientContext,
): () => void | Promise<void> {
  if (
    typeof client.subscribe !== "function" ||
    typeof client.addComposerPill !== "function"
  ) {
    return () => undefined;
  }

  const extClient = client as ExtendedPluginClientContext;
  const openPanel =
    typeof client.openPanel === "function" ? client.openPanel.bind(client) : undefined;
  const selectedJobs = createSelectedJobStore();
  const liveRuntimeByAgent = new Map<string, string>();
  let disposed = false;

  const getWorkspaceLayoutOpen = (
    workspaceId: string,
  ): WorkspaceLayoutHandle["open"] | undefined => {
    if (typeof extClient.workspaceLayout !== "function") return undefined;
    try {
      const layout = extClient.workspaceLayout(workspaceId);
      return typeof layout?.open === "function" ? layout.open.bind(layout) : undefined;
    } catch {
      return undefined;
    }
  };

  const openExplorerFallback = (workspaceId: string, agentId: string): boolean => {
    if (disposed || !openPanel) return false;
    try {
      openPanel(JOBS_PANEL_ID, {
        workspaceId,
        agentId,
        location: "explorer",
      });
      return true;
    } catch {
      // Host rejected panel open (e.g., workspace closed while clicking).
      return false;
    }
  };

  const hasPanelOpenApi =
    typeof extClient.workspaceLayout === "function" || openPanel !== undefined;

  let removePanel: AgentPanelCleanup | undefined;
  let canOpenJobPanel: ((workspaceId: string) => boolean) | undefined;
  let onOpenJobPanel: ((target: OpenJobPanelTarget) => Promise<boolean>) | undefined;

  if (typeof extClient.addAgentPanel === "function" && hasPanelOpenApi) {
    const PanelComponent = createBackgroundJobPanel(selectedJobs);
    removePanel = extClient.addAgentPanel({
      id: JOBS_PANEL_ID,
      title: "Jobs",
      icon: JOBS_PILL_ICON,
      locations: ["workspace", "explorer"],
      params: JOB_PANEL_PARAMS_SCHEMA,
      Component: PanelComponent,
    });

    canOpenJobPanel = (workspaceId) => {
      if (disposed) return false;
      const normalizedWorkspaceId = workspaceId.trim();
      if (!normalizedWorkspaceId) return false;
      return (
        openPanel !== undefined ||
        getWorkspaceLayoutOpen(normalizedWorkspaceId) !== undefined
      );
    };

    onOpenJobPanel = async ({ workspaceId, agentId, jobId, runtimeId }) => {
      if (disposed) return false;
      const normalizedWorkspaceId = workspaceId.trim();
      const normalizedAgentId = agentId.trim();
      const normalizedJobId = jobId.trim();
      if (!normalizedWorkspaceId || !normalizedAgentId || !normalizedJobId) return false;

      const liveRuntimeId = liveRuntimeByAgent.get(normalizedAgentId);
      if (liveRuntimeId && runtimeId && liveRuntimeId !== runtimeId) return false;

      const layoutOpen = getWorkspaceLayoutOpen(normalizedWorkspaceId);
      if (!layoutOpen && !openPanel) return false;

      // Select before opening so Paseo 0.19's `{ agentId }` retry mounts with the right job, then
      // roll back if every path fails.
      const previousSelection = selectedJobs.getSelection(normalizedAgentId);
      const rollbackSelection = (): void => {
        if (previousSelection) {
          selectedJobs.select(
            normalizedAgentId,
            previousSelection.jobId,
            previousSelection.runtimeId,
          );
        } else {
          selectedJobs.clear(normalizedAgentId);
        }
      };
      selectedJobs.select(normalizedAgentId, normalizedJobId, runtimeId ?? liveRuntimeId);

      // Step through 0.20+ (`{ agentId, jobId }` beside) -> 0.19.x (`{ agentId }` beside,
      // using `selectedJobs` for `jobId`) -> 0.16–0.18 Explorer fallback. Sync throws happen
      // before `await` suspends; async rejections continue after checking `disposed`.
      if (layoutOpen) {
        const attempts: ReadonlyArray<Readonly<Record<string, string>>> = [
          { agentId: normalizedAgentId, jobId: normalizedJobId },
          { agentId: normalizedAgentId },
        ];
        for (const params of attempts) {
          if (disposed) {
            rollbackSelection();
            return false;
          }
          try {
            await layoutOpen(
              { panelId: JOBS_PANEL_ID, params },
              { placement: { type: "beside" } },
            );
            return true;
          } catch {
            // Retry `{ agentId }` on Paseo 0.19.x strict validation, then fall back to Explorer.
          }
        }
      }
      if (!openExplorerFallback(normalizedWorkspaceId, normalizedAgentId)) {
        rollbackSelection();
        return false;
      }
      return true;
    };
  }

  let controller!: ReturnType<typeof createBackgroundJobsPillController>;
  const PopoverContent = createBackgroundJobsPopover({
    onOpen: (agentId) => controller.onPopoverOpen(agentId),
    onClose: (agentId) => controller.onPopoverClose(agentId),
    canOpenJobPanel,
    onOpenJobPanel,
  });

  controller = createBackgroundJobsPillController({
    addPill({ workspaceId, agentId, label, visible }) {
      const registration = client.addComposerPill({
        id: JOBS_PILL_ID,
        workspaceId,
        agentId,
        button: {
          title: "Jobs",
          icon: JOBS_PILL_ICON,
          label,
          visible,
          behavior: {
            kind: "popover",
            Content: PopoverContent,
          },
        },
      });
      return {
        update(patch) {
          registration.update({ label: patch.label, visible: patch.visible });
        },
        remove() {
          registration.remove();
        },
      };
    },
    async resolveWorkspaceId(agentId) {
      const agents = client.paseo?.agents;
      if (!agents || typeof agents.ref !== "function") return undefined;
      const handle = agents.ref(agentId);
      if (handle.workspaceId) return handle.workspaceId;
      const refreshed = await handle.refresh().catch(() => null);
      return refreshed?.agent.workspaceId ?? handle.workspaceId ?? undefined;
    },
    onAgentEvicted(agentId) {
      selectedJobs.clear(agentId);
    },
  });

  let teardown: Promise<void> | undefined;
  const release = async (): Promise<void> => {
    disposed = true;
    controller.dispose();
    selectedJobs.clearAll();
    if (typeof removePanel === "function") {
      try {
        await removePanel();
      } catch {
        // Always continue releasing remaining resources.
      }
    }
  };

  let subscription: ReturnType<PluginClientContext["subscribe"]>;
  try {
    subscription = client.subscribe(
      watchAgentJobsSummaries,
      {},
      (event) => {
        const incomingAgents = new Set<string>();
        for (const summary of event.summaries) {
          incomingAgents.add(summary.agentId);
          liveRuntimeByAgent.set(summary.agentId, summary.runtimeId);
        }
        for (const agentId of [...liveRuntimeByAgent.keys()]) {
          if (!incomingAgents.has(agentId)) liveRuntimeByAgent.delete(agentId);
        }
        controller.applySummaries(event.summaries);
      },
      {
        onClosed: () => {
          controller.applySummaries([]);
        },
      },
    );
  } catch (error) {
    teardown = release();
    void teardown.catch(() => undefined);
    throw error;
  }
  void subscription.ready?.catch(() => undefined);

  return () =>
    (teardown ??= (async () => {
      await release();
      try {
        if (typeof subscription.release === "function") {
          await subscription.release();
        } else {
          subscription();
        }
      } catch {
        // Ignore host teardown errors on dispose.
      }
    })());
}
