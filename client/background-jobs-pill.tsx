import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  JOBS_PILL_ICON,
  watchAgentJobsSummaries,
} from "../shared/background-jobs.js";
import { createBackgroundJobsPillController } from "./background-jobs-model.js";
import { createBackgroundJobsPopover } from "./background-jobs-popover.js";

/**
 * Registers live per-agent `Jobs` composer pills on Paseo 0.16+ hosts.
 * On Paseo 0.11–0.15 (where `client.subscribe` is absent), returns a no-op cleanup.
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

  let controller!: ReturnType<typeof createBackgroundJobsPillController>;
  const PopoverContent = createBackgroundJobsPopover({
    onOpen: (agentId) => controller.onPopoverOpen(agentId),
    onClose: (agentId) => controller.onPopoverClose(agentId),
  });

  controller = createBackgroundJobsPillController({
    addPill({ id, workspaceId, agentId, title, label, visible }) {
      const registration = client.addComposerPill({
        id,
        workspaceId,
        agentId,
        button: {
          title,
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
          registration.update({
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.label !== undefined ? { label: patch.label } : {}),
            ...(patch.visible !== undefined ? { visible: patch.visible } : {}),
          });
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
  });

  const subscription = client.subscribe(
    watchAgentJobsSummaries,
    {},
    (event) => {
      controller.applySummaries(event.summaries);
    },
    {
      onClosed: () => {
        controller.applySummaries([]);
      },
    },
  );
  void subscription.ready?.catch(() => undefined);

  return async () => {
    controller.dispose();
    if (typeof subscription.release === "function") {
      await subscription.release().catch(() => undefined);
    } else {
      subscription();
    }
  };
}
