import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  stopAgentJob,
  watchAgentJobOutput,
  watchAgentJobs,
  watchAgentJobsSummaries,
} from "./shared/background-jobs.js";
import { DSH_SETTINGS } from "./shared/settings.js";
import { DEFAULT_PROFILE } from "./shared/profile.js";
import { createBackgroundJobsHub } from "./server/background-jobs.js";
import { bridgeEnv, launchDshBridge, type LaunchBridgeOptions, type SessionLaunch } from "./server/bridge-client.js";
import { currentDshConfigured } from "./server/dsh-config.js";
import { defaultDshCommand } from "./server/dsh-spawn.js";
import { DSH_BRIDGE_SOURCE } from "./server/generated-bridge.js";
import { createDshProvider } from "./server/provider.js";
import type { ProviderConnection, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { createSubagentSettingsAccess } from "./server/subagent-settings.js";
import { createModelImportAccess } from "./server/model-import.js";
import type { SettingsTarget } from "./server/profile-target.js";
import { readSubagentSettings, saveSubagentSettings } from "./shared/subagent-settings.js";
import {
  applyModelImport,
  previewModelImport,
  refreshModelImport,
} from "./shared/model-import.js";
import { readProviderName, setProviderName } from "./shared/provider-name.js";
import { getProviderName, updateProviderName } from "./server/provider-name.js";

const HOST_EXIT_EVENTS = ["disconnect", "SIGTERM", "SIGINT"] as const;
// A pending host request must not keep an orphaned worker alive after its host is gone.
const HOST_EXIT_DEADLINE_MS = 10_000;

// Paseo compiles this entry in a clean plugin directory without the host client
// package, so name only the discovery calls used here instead of `PaseoApi`.
type ProviderDiscoveryApi = {
  providers: {
    listAvailable(): Promise<unknown>;
    refresh(input: { providers: string[] }): Promise<unknown>;
    listModels(provider: string): Promise<{ error?: string | null }>;
  };
};

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(DSH_SETTINGS);
  server.handle(readProviderName, (_input, { paseo }) => getProviderName(paseo.config));
  server.handle(setProviderName, ({ enabled }, { paseo }) => updateProviderName(paseo.config, enabled));
  let providerLaunch: ProviderLaunch | undefined;
  let observedProviderLaunch = false;
  // Read per call, not once: a changed setting applies to new sessions and new catalog discovery.
  // The default profile lookup follows the environment the bridge actually launches with.
  const configured = (launch?: SessionLaunch) => currentDshConfigured(bridgeEnv(launch ?? {}), settings);
  const startup = new AbortController();
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(task: Promise<T>): Promise<T> => {
    inFlight.add(task);
    void task.then(() => inFlight.delete(task), () => inFlight.delete(task));
    return task;
  };
  const openBridge = (options: LaunchBridgeOptions) =>
    track(launchDshBridge({ ...options, signal: startup.signal }));
  const connections = new Set<ProviderConnection>();
  const settingsTarget = async (): Promise<SettingsTarget> => {
    const launch = providerLaunch;
    return { configured: await configured({ providerLaunch: launch }), launch };
  };
  const openSettingsBridge = ({ configured, launch }: SettingsTarget, lightweight = false) => openBridge({
    bridgeSource: DSH_BRIDGE_SOURCE,
    executable: configured.executable,
    profile: configured.profile,
    startupTimeoutMs: configured.startupTimeoutMs,
    providerLaunch: launch,
    createIfMissing: !lightweight && configured.profileIsDefault && configured.profile === DEFAULT_PROFILE,
    ...(lightweight ? { lightweight: true } : {}),
  });
  const subagents = createSubagentSettingsAccess({ target: settingsTarget, open: openSettingsBridge });
  const modelImport = createModelImportAccess({
    target: settingsTarget,
    open: (target) => openSettingsBridge(target, true),
  });
  // Provider discovery supplies the same resolved command and environment used for sessions.
  const refreshLaunch = async (paseo: ProviderDiscoveryApi) => {
    await paseo.providers.refresh({ providers: ["dsh-pi"] });
    const result = await paseo.providers.listModels("dsh-pi");
    if (result.error) throw new Error(result.error);
  };
  let importDiscoveries = 0;
  let catalogRevision = 0;
  const refreshForImport = async (paseo: ProviderDiscoveryApi) => {
    importDiscoveries++;
    try {
      await refreshLaunch(paseo);
    } catch {
      throw new Error("Paseo could not load the active DeepSeek Harness profile.");
    } finally {
      importDiscoveries--;
    }
  };
  server.handle(readSubagentSettings, async (_input, { paseo }) => {
    await refreshLaunch(paseo);
    return subagents.read();
  });
  server.handle(saveSubagentSettings, async (input, { paseo }) => {
    await refreshLaunch(paseo);
    return subagents.save(input);
  });
  server.handle(previewModelImport, async (_input, { paseo }) => {
    if (!observedProviderLaunch) {
      // Availability resolves the provider launch without opening a model catalog.
      await (paseo as ProviderDiscoveryApi).providers.listAvailable().catch(() => undefined);
    }
    if (!observedProviderLaunch) {
      return {
        supported: false, profile: "", sourceAvailable: false, providers: [], revision: "",
        reason: "Open the DeepSeek Harness model list in Paseo, then reload this preview.",
      };
    }
    return modelImport.preview();
  });
  server.handle(applyModelImport, async (input) => {
    if (!observedProviderLaunch) throw new Error("model-import-stale: Reload the import preview.");
    const result = await modelImport.apply(input);
    if (result.changed) catalogRevision++;
    return result;
  });
  server.handle(refreshModelImport, async (_input, { paseo }) => {
    // Also recover a stale catalog if the previous write timed out after committing.
    catalogRevision++;
    await refreshForImport(paseo);
    return { refreshed: true };
  });
  const backgroundJobs = createBackgroundJobsHub();
  server.handle(stopAgentJob, (input) => backgroundJobs.stopJob(input));
  server.handle(watchAgentJobsSummaries, (_input, context) => {
    backgroundJobs.subscribeSummaries(context);
  });
  server.handle(watchAgentJobs, (input, context) => {
    backgroundJobs.subscribeAgentJobs(input, context);
  });
  server.handle(watchAgentJobOutput, (input, context) => {
    backgroundJobs.subscribeJobOutput(input, context);
  });
  const provider = createDshProvider({
    configured,
    catalogRevision: () => catalogRevision,
    observeLaunch: (launch) => { providerLaunch = launch; observedProviderLaunch = true; },
    command: defaultDshCommand(process.env),
    jobsObserver: backgroundJobs,
    createBridge: async (launch, discovery) => {
      startup.signal.throwIfAborted();
      const importDiscovery = discovery && importDiscoveries > 0;
      const { executable, profile, profileIsDefault, startupTimeoutMs } = await configured(launch);
      return openBridge({
        ...launch, bridgeSource: DSH_BRIDGE_SOURCE, executable, profile,
        createIfMissing: profileIsDefault && profile === DEFAULT_PROFILE, startupTimeoutMs,
        ...(importDiscovery ? { skipSubagentInitialization: true } : {}),
      });
    },
  });
  server.registerProvider({
    ...provider,
    async connect(request) {
      const task = provider.connect(request).then(async (connection) => {
        // Shutdown snapshots `connections` synchronously, so a connection that
        // resolves afterwards must close itself rather than stay open.
        if (startup.signal.aborted) {
          await connection.close();
          startup.signal.throwIfAborted();
        }
        const tracked: ProviderConnection = {
          version: connection.version,
          capabilities: connection.capabilities,
          send: (input) => connection.send(input),
          onEvent: (listener) => connection.onEvent(listener),
          close: () => connection.close().finally(() => { connections.delete(tracked); }),
        };
        connections.add(tracked);
        return tracked;
      });
      return track(task);
    },
  });
  let hostExitHandled = false;
  let shutdownTask: Promise<void> | undefined;
  const shutdown = () => (shutdownTask ??= (async () => {
    startup.abort();
    backgroundJobs.dispose();
    await Promise.allSettled([
      subagents.dispose(),
      modelImport.dispose(),
      ...inFlight,
      ...Array.from(connections, (connection) => connection.close()),
    ]);
    for (const event of HOST_EXIT_EVENTS) process.off(event, onHostExit);
  })());
  const onHostExit = () => {
    if (hostExitHandled) return;
    hostExitHandled = true;
    // A late plugin reply on the closed host channel reports this code as a
    // process "error"; absorb it so cleanup can finish. Anything else stays fatal.
    process.on("error", (error: NodeJS.ErrnoException) => {
      if (error?.code !== "ERR_IPC_CHANNEL_CLOSED") throw error;
    });
    // The stderr pipe has no reader once the host is gone; a broken pipe from a
    // diagnostic write must not kill the worker in the middle of cleanup.
    process.stderr.on("error", (error: NodeJS.ErrnoException) => {
      if (error?.code !== "EPIPE") throw error;
    });
    // Failsafe: exiting still closes every bridge's stdin, and DSH releases its
    // write lease on EOF, so a stuck request cannot leave the worker behind.
    const deadline = setTimeout(() => process.exit(0), HOST_EXIT_DEADLINE_MS);
    deadline.unref();
    void shutdown().finally(() => {
      clearTimeout(deadline);
      process.exit(0);
    });
  };
  for (const event of HOST_EXIT_EVENTS) process.on(event, onHostExit);
  return shutdown;
}
