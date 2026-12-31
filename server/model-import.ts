import type {
  ModelImportApplyInput,
  ModelImportApplyResult,
  ModelImportPreview,
} from "../shared/model-import.js";
import { modelImportErrorCode, modelImportErrorMessage } from "../shared/model-import-errors.js";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import type { DshBridge } from "./bridge-client.js";
import { settingsTargetKey, type SettingsTarget } from "./profile-target.js";

const CLOSE_FAILURE_DIAGNOSTIC = "[paseo-dsh-direct] failed to close a DSH model import bridge";

/** Each model import operation owns a short-lived lightweight bridge; no worker is retained. */
export function createModelImportAccess(options: {
  target(): Promise<SettingsTarget>;
  open(target: SettingsTarget): Promise<DshBridge>;
}) {
  let disposed = false;
  const pending = new Set<Promise<unknown>>();
  const closeBridge = async (bridge: DshBridge): Promise<void> => {
    try {
      await bridge.close();
    } catch {
      // A failed cleanup must not turn a completed write into a failed response.
      console.error(CLOSE_FAILURE_DIAGNOSTIC);
    }
  };
  const track = <T>(task: Promise<T>): Promise<T> => {
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  };
  const withBridge = async <T>(target: SettingsTarget, run: (bridge: DshBridge) => Promise<T>): Promise<T> => {
    if (disposed) throw new Error("Plugin is shutting down");
    let bridge: DshBridge | undefined;
    try {
      bridge = await options.open(target);
      if (disposed) throw new Error("Plugin is shutting down");
      return await run(bridge);
    } catch (error) {
      const code = bridge && error instanceof Error ? modelImportErrorCode(error.message) : undefined;
      throw new Error(modelImportErrorMessage(code ?? "failed", "Could not complete the DSH model import request."));
    } finally {
      if (bridge) await closeBridge(bridge);
    }
  };

  const apply = (input: ModelImportApplyInput): Promise<ModelImportApplyResult> => {
    if (disposed) return Promise.reject(new Error("Plugin is shutting down"));
    return track((async () => {
      const target = await options.target();
      const key = settingsTargetKey(target);
      const profile = target.configured.profile ?? DEFAULT_PROFILE;
      const prefix = `${key}:`;
      const revision = input.revision.startsWith(prefix) ? input.revision.slice(prefix.length) : "";
      if (input.profile !== profile || !revision) {
        throw new Error(
          modelImportErrorMessage("stale", "DSH launch settings changed; reload the preview and try again."),
        );
      }
      return withBridge(target, async (bridge) => {
        // Starting DSH can take longer than saving connection settings elsewhere.
        if (settingsTargetKey(await options.target()) !== key) {
          throw new Error(modelImportErrorMessage("stale", "DSH launch settings changed; reload the preview and try again."));
        }
        if (disposed) throw new Error("Plugin is shutting down");
        return bridge.request("model-import.apply", { profile, revision, selection: input.selection });
      });
    })());
  };

  return {
    preview(): Promise<ModelImportPreview> {
      if (disposed) return Promise.reject(new Error("Plugin is shutting down"));
      return track((async () => {
        const target = await options.target();
        const key = settingsTargetKey(target);
        const view = await withBridge(target, (bridge) => bridge.request("model-import.preview", {}));
        return view.supported ? { ...view, revision: `${key}:${view.revision}` } : view;
      })());
    },
    apply,
    async dispose() {
      disposed = true;
      await Promise.allSettled(pending);
    },
  };
}
