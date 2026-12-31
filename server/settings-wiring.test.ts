import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderLaunch, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { SettingsDefinition } from "@getpaseo/plugin";
import type { DshBridge, LaunchBridgeOptions } from "./bridge-client.js";
import { DEFAULT_PROFILE, LEGACY_PROFILE } from "../shared/profile.js";
import type { DshSettingsValues } from "../shared/settings.js";
import type { SubagentSettingsView } from "../shared/subagent-settings.js";
import type { ModelImportApplyResult, ModelImportPreview } from "../shared/model-import.js";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const bridgeSource = "settings-wiring-test bridge source";

// Bundle the actual contribution and its provider/config/settings implementations.
// Only the entry's process launcher and generated bridge asset are replaced.
const bundledEntry = build({
  entryPoints: [path.join(root, "index.server.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [{
    name: "settings-wiring-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/server\/(bridge-client|generated-bridge)\.js$/ }, (args) => {
        if (args.importer !== path.join(root, "index.server.ts")) return;
        return { path: args.path, namespace: "settings-wiring" };
      });
      builder.onLoad({ filter: /.*/, namespace: "settings-wiring" }, ({ path: modulePath }) => ({
        contents: modulePath.endsWith("bridge-client.js")
          ? `export const launchDshBridge = launchDshBridgeMock;
export const bridgeEnv = (options) => ({ ...(options.providerLaunch?.env ?? process.env), ...options.env });`
          : `export const DSH_BRIDGE_SOURCE = ${JSON.stringify(bridgeSource)};`,
      }));
    },
  }],
}).then((result) => result.outputFiles[0].text);

const providerLaunch: ProviderLaunch = {
  command: "/test/daemon/dsh",
  args: ["--test-launch"],
  env: { DSH_HOME: "/test/dsh-home" },
};

const modelImportPreview: ModelImportPreview = {
  supported: true,
  profile: "paseo-dsh-direct",
  sourceAvailable: true,
  providers: [],
  revision: "native-model-import",
};
const modelImportResult: ModelImportApplyResult = {
  changed: true, addedProviders: 1, updatedProviders: 0, addedModels: 1, replacedModels: 0,
};

async function fixture(initial: DshSettingsValues, options: { gateLaunch?: boolean; launch?: ProviderLaunch; connectOnDiscovery?: boolean } = {}) {
  const launch = options.launch ?? providerLaunch;
  const launches: Array<{ options: LaunchBridgeOptions; snapshot: LaunchBridgeOptions; bridge: DshBridge; closed: number }> = [];
  const bridgeRequests: Array<{ method: string; params: unknown }> = [];
  const warnings: string[] = [];
  const reads: string[] = [];
  let releaseLaunch = () => {};
  const launchGate = options.gateLaunch
    ? new Promise<void>((resolve) => { releaseLaunch = resolve; })
    : undefined;
  let markLaunched = () => {};
  const launched = new Promise<void>((resolve) => { markLaunched = resolve; });
  let definition: SettingsDefinition | undefined;
  let values = structuredClone(initial);
  let revision = "host-0";
  let writes = 0;
  let provider: ProviderRegistration | undefined;
  type Handler = (...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const discovery: string[] = [];
  const paseo = { providers: {
    async listAvailable() { return {}; },
    async refresh(input: { providers: string[] }) {
      assert.deepEqual(input, { providers: ["dsh-pi"] });
      discovery.push("refresh");
      // The daemon refreshes provider discovery before the settings handler opens its bridge.
      await provider!.getCatalogCacheKey!({ scope: "global", launch });
    },
    async listModels(id: string) {
      assert.equal(id, "dsh-pi");
      discovery.push("listModels");
      if (options.connectOnDiscovery) {
        const connection = await provider!.connect({ versions: [1], capabilities: [], launch });
        await connection.close();
      }
      return { models: [] };
    },
  } };
  const settings = {
    async read() {
      reads.push(revision);
      return { status: "ready" as const, values: definition!.schema.parse(structuredClone(values)), revision };
    },
    async save(next: DshSettingsValues, expectedRevision: string) {
      if (expectedRevision !== revision) return false;
      values = definition!.schema.parse(structuredClone(next)) as DshSettingsValues;
      revision = `host-${++writes}`;
      return true;
    },
  };
  const launchDshBridgeMock = async (options: LaunchBridgeOptions): Promise<DshBridge> => {
    markLaunched();
    if (launchGate) await launchGate;
    const record = { options, snapshot: { ...structuredClone({ ...options, signal: undefined }), signal: options.signal }, bridge: undefined as unknown as DshBridge, closed: 0 };
    const profile = options.profile ?? DEFAULT_PROFILE;
    const view: SubagentSettingsView = {
      supported: true, profile, revision: "native-revision", initialized: true,
      selection: { enabled: false, allowedModels: [] }, models: [], failedProviders: [],
    };
    record.bridge = {
      executable: options.executable ?? launch.command,
      initialized: {
        protocolVersion: 1, profile,
        capabilities: { stream: true, approvals: true, questions: true, history: true, cancel: true },
        catalog: { models: [], presets: [] },
      },
      async request(method, params) {
        bridgeRequests.push({ method, params });
        if (method === "subagent.settings.read") {
          assert.deepEqual(params, {});
          return view as never;
        }
        if (method === "model-import.preview") {
          assert.deepEqual(params, {});
          return modelImportPreview as never;
        }
        if (method === "model-import.apply") return modelImportResult as never;
        throw new Error(`unexpected bridge request ${method}`);
      },
      on: () => () => {},
      onFailure: () => () => {},
      async close() { record.closed++; },
    };
    launches.push(record);
    return record.bridge;
  };
  const exits: number[] = [];
  let resolveExit = () => {};
  const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
  const stderr = Object.assign(new EventEmitter(), {
    write: (line: string) => warnings.push(line),
  });
  const hostProcess = Object.assign(new EventEmitter(), {
    env: {},
    platform: "linux",
    stderr,
    exit(code: number) {
      exits.push(code);
      resolveExit();
    },
  });
  const module = { exports: {} as { default: (server: PluginServerContext) => () => Promise<void> } };
  // Give the bundle an isolated process facade: no user env overrides or stderr output.
  const evaluate = new Function("require", "module", "exports", "process", "launchDshBridgeMock", await bundledEntry);
  evaluate(require, module, module.exports, hostProcess, launchDshBridgeMock);
  const dispose = module.exports.default({
    registerSettings(registered: SettingsDefinition) {
      assert.equal(registered.id, "dsh");
      assert.equal(registered.scope, "host");
      assert.equal(registered.version, 1);
      definition = registered;
      return settings;
    },
    registerProvider(registered: ProviderRegistration) { provider = registered; },
    handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); },
  } as unknown as PluginServerContext);
  assert.ok(provider);
  return {
    handlers,
    launches, bridgeRequests, warnings, reads, discovery, settings, hostProcess, exits, exited, launched,
    releaseLaunch: () => releaseLaunch(),
    async connect() {
      return provider!.connect({ versions: [1], capabilities: [], launch });
    },
    async readSubagents() {
      const handler = handlers.get("subagent-settings.read");
      assert.ok(handler, "the real entry must register readSubagentSettings");
      return handler({}, { paseo }) as Promise<SubagentSettingsView>;
    },
    async save(next: DshSettingsValues) {
      const current = await settings.read();
      assert.equal(await settings.save(next, current.revision), true);
    },
    async previewModelImport() {
      const handler = handlers.get("model-import.preview");
      assert.ok(handler, "the real entry must register previewModelImport");
      return handler({}, { paseo }) as Promise<ModelImportPreview>;
    },
    async applyModelImport(input: { profile: string; revision: string; selection: Array<{ id: string; models?: string[] }> }) {
      const handler = handlers.get("model-import.apply");
      assert.ok(handler, "the real entry must register applyModelImport");
      return handler(input, { paseo }) as Promise<ModelImportApplyResult>;
    },
    async refreshModelImport() {
      const handler = handlers.get("model-import.refresh");
      assert.ok(handler, "the real entry must register refreshModelImport");
      return handler({}, { paseo }) as Promise<{ refreshed: boolean }>;
    },
    async dispose() {
      await dispose();
    },
  };
}

function assertLaunch(options: LaunchBridgeOptions, expected: DshSettingsValues, timeout: number | undefined) {
  assert.equal(options.bridgeSource, bridgeSource);
  assert.equal(options.executable, expected.executable);
  assert.equal(options.profile, expected.profile);
  assert.equal(options.startupTimeoutMs, timeout);
  assert.deepEqual(options.providerLaunch, providerLaunch);
}

test("resolves an unset profile from the launch environment and marks it for creation", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-wiring-fresh-"));
  const launch = { ...providerLaunch, env: { DSH_HOME: home } };
  const f = await fixture({}, { launch });
  t.after(async () => {
    await f.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await f.connect();
  assert.equal(f.launches[0].options.profile, DEFAULT_PROFILE);
  assert.equal(f.launches[0].options.createIfMissing, true);
  assert.equal((await f.readSubagents()).profile, DEFAULT_PROFILE);
  assert.deepEqual(f.warnings, []);
});

test("keeps an existing web-template paseo profile and does not create the new default", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-wiring-legacy-"));
  const legacy = path.join(home, "profiles", LEGACY_PROFILE);
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "package.json"), JSON.stringify({
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
  }));
  const launch = { ...providerLaunch, env: { DSH_HOME: home } };
  const f = await fixture({}, { launch });
  t.after(async () => {
    await f.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await f.connect();
  assert.equal(f.launches[0].options.profile, LEGACY_PROFILE);
  // The reused legacy name is never recreated if its directory disappears.
  assert.equal(f.launches[0].options.createIfMissing, false);
  assert.equal((await f.readSubagents()).profile, LEGACY_PROFILE);
  assert.deepEqual(f.warnings, []);
});

test("selects the profile named by the plugin-owned variable in the launch environment", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-wiring-env-"));
  const named = path.join(home, "profiles", "existing");
  await mkdir(named, { recursive: true });
  await writeFile(path.join(named, "package.json"), JSON.stringify({
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
  }));
  const launch = { ...providerLaunch, env: { DSH_HOME: home, PASEO_DSH_DIRECT_PROFILE: "existing" } };
  const f = await fixture({}, { launch });
  t.after(async () => {
    await f.dispose();
    await rm(home, { recursive: true, force: true });
  });
  await f.connect();
  assert.equal(f.launches[0].options.profile, "existing");
  // A named profile is used as-is and never created or replaced by the plugin.
  assert.equal(f.launches[0].options.createIfMissing, undefined);
  assert.equal((await f.readSubagents()).profile, "existing");
  assert.deepEqual(f.warnings, []);
});

test("the contribution hot-reads host settings for provider connect and subagent settings without changing existing bridges", async (t) => {
  const legacy = { executable: "/test/legacy/dsh", profile: "legacy" };
  const f = await fixture(legacy);
  t.after(() => f.dispose());

  const cases: Array<{ values: DshSettingsValues; timeout?: number }> = [
    { values: legacy },
    { values: { executable: "/test/min/dsh", profile: "minimum", startupTimeoutSeconds: "1" }, timeout: 1_000 },
    { values: { executable: "/test/max/dsh", profile: "maximum", startupTimeoutSeconds: "600" }, timeout: 600_000 },
    { values: { executable: "/test/blank/dsh", profile: "blank", startupTimeoutSeconds: " \t " } },
  ];
  const originalSettings = await f.settings.read();
  for (const [index, { values, timeout }] of cases.entries()) {
    if (index > 0) {
      await f.save(values);
      assert.equal(await f.settings.save({ profile: "stale", startupTimeoutSeconds: "600" }, originalSettings.revision), false);
      assert.equal(f.launches.length, index * 2, "saving settings must not relaunch active bridges");
    }
    await f.connect();
    const read = await f.readSubagents();
    assert.equal(read.profile, values.profile);
    assertLaunch(f.launches[index * 2].options, values, timeout);
    assertLaunch(f.launches[index * 2 + 1].options, values, timeout);
    assert.equal(f.launches[index * 2].closed, 0);
    assert.equal(f.launches[index * 2 + 1].closed, 1, "settings reads must release their temporary bridge");
    for (const launch of f.launches) assert.deepEqual(launch.options, launch.snapshot);
  }
  assert.deepEqual(f.discovery, cases.flatMap(() => ["refresh", "listModels"]));
  assert.deepEqual([...new Set(f.reads)], ["host-0", "host-1", "host-2", "host-3"]);
  assert.deepEqual(f.warnings, []);
  assert.equal(f.launches[0].closed, 0, "the first provider bridge remains alive with its original options");
});

test("model import handlers use lightweight bridges and keep refresh in a separate RPC", async (t) => {
  const f = await fixture({}, { connectOnDiscovery: true });
  t.after(() => f.dispose());
  assert.equal((await f.previewModelImport()).supported, false);
  assert.equal(f.launches.length, 0);
  await f.connect();
  const preview = await f.previewModelImport();
  assert.ok(preview.revision.endsWith(":native-model-import"));
  assert.notEqual(preview.revision, modelImportPreview.revision);
  const previewLaunch = f.launches[1]!;
  assert.equal(previewLaunch.options.lightweight, true);
  assert.equal(previewLaunch.options.createIfMissing, false);
  assert.equal(previewLaunch.closed, 1);
  assert.equal(f.bridgeRequests.at(-1)?.method, "model-import.preview");
  assert.deepEqual(f.discovery, []);

  const result = await f.applyModelImport({
    profile: preview.profile,
    revision: preview.revision,
    selection: [{ id: "kimi", models: ["m"] }],
  });
  assert.deepEqual(result, modelImportResult);
  const applyLaunch = f.launches[2]!;
  assert.equal(applyLaunch.options.lightweight, true);
  assert.equal(applyLaunch.closed, 1);
  assert.deepEqual(f.bridgeRequests.at(-1), {
    method: "model-import.apply",
    params: { profile: preview.profile, revision: "native-model-import", selection: [{ id: "kimi", models: ["m"] }] },
  });
  assert.deepEqual(f.discovery, []);

  const refreshed = await f.refreshModelImport();
  assert.deepEqual(refreshed, { refreshed: true });
  assert.deepEqual(f.discovery, ["refresh", "listModels"], "refresh is a separate RPC after apply");
  assert.equal(f.launches[3].options.skipSubagentInitialization, true);
  assert.equal(f.launches[0].closed, 0);
});

test("invalid timeout text only drops the timeout on both actual entry launch paths", async (t) => {
  const f = await fixture({});
  t.after(() => f.dispose());
  for (const text of ["soon", "1.5", "0", "601"]) {
    const values = { executable: "/test/configured/dsh", profile: "configured", startupTimeoutSeconds: text };
    await f.save(values);
    const start = f.launches.length;
    await f.connect();
    await f.readSubagents();
    assertLaunch(f.launches[start].options, values, undefined);
    assertLaunch(f.launches[start + 1].options, values, undefined);
  }
  assert.ok(f.warnings.length > 0);
  assert.ok(f.warnings.every((line) => line.includes("ignoring the startup timeout setting")));
});

const HOST_EXIT_EVENTS = ["disconnect", "SIGTERM", "SIGINT"] as const;

for (const event of HOST_EXIT_EVENTS) {
  test(`host ${event} closes active connections and requests worker exit`, { timeout: 5_000 }, async () => {
    const f = await fixture({});
    await f.connect();
    assert.equal(f.launches[0].closed, 0);
    for (const name of HOST_EXIT_EVENTS) assert.equal(f.hostProcess.listenerCount(name), 1);

    f.hostProcess.emit(event);
    f.hostProcess.emit(event);
    if (event === "disconnect") {
      assert.doesNotThrow(() => f.hostProcess.emit(
        "error",
        Object.assign(new Error("Channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }),
      ));
      assert.doesNotThrow(() => f.hostProcess.stderr.emit(
        "error",
        Object.assign(new Error("Broken pipe"), { code: "EPIPE" }),
      ));
      assert.throws(
        () => f.hostProcess.stderr.emit("error", Object.assign(new Error("Disk full"), { code: "ENOSPC" })),
        /Disk full/,
      );
    }
    await f.exited;

    assert.equal(f.launches[0].options.signal?.aborted, true);
    assert.equal(f.launches[0].closed, 1);
    assert.deepEqual(f.exits, [0]);
    for (const name of HOST_EXIT_EVENTS) assert.equal(f.hostProcess.listenerCount(name), 0);
  });
}

test("normal unload closes active connections without exiting the worker", { timeout: 5_000 }, async () => {
  const f = await fixture({});
  await f.connect();
  await f.dispose();
  assert.equal(f.launches[0].closed, 1);
  assert.deepEqual(f.exits, []);
  for (const name of HOST_EXIT_EVENTS) assert.equal(f.hostProcess.listenerCount(name), 0);
});

test("the host-exit deadline stops a worker whose cleanup stalls", { timeout: 5_000 }, async (t) => {
  const f = await fixture({}, { gateLaunch: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connecting = f.connect();
  await f.launched;
  f.hostProcess.emit("disconnect");
  t.mock.timers.tick(10_000);
  assert.deepEqual(f.exits, [0], "the deadline must exit without waiting for the stalled bridge");
  f.releaseLaunch();
  await assert.rejects(connecting, (error: Error) => error.name === "AbortError");
});

test("a connection that resolves during shutdown is closed before the worker exits", { timeout: 5_000 }, async () => {
  const f = await fixture({}, { gateLaunch: true });
  const connecting = f.connect();
  await f.launched;
  f.hostProcess.emit("disconnect");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.exits, [], "the worker must wait for the connecting bridge");
  f.releaseLaunch();
  await assert.rejects(connecting, (error: Error) => error.name === "AbortError");
  await f.exited;
  assert.equal(f.launches[0].closed, 1);
  assert.deepEqual(f.exits, [0]);
});

test("job subscription handlers stay open until the host aborts", async (t) => {
  const f = await fixture({});
  t.after(() => f.dispose());
  const abort = new AbortController();
  t.after(() => abort.abort());
  const context = { push: async () => undefined, signal: abort.signal };
  assert.ok(f.handlers.has("dsh.jobs.stop"));
  for (const [name, input] of [
    ["dsh.jobs.summaries", {}],
    ["dsh.jobs.agent", { agentId: "a-1" }],
    ["dsh.jobs.output", { agentId: "a-1", runtimeId: "rt-1", jobId: "bash-1" }],
  ] as const) {
    const handler = f.handlers.get(name);
    assert.ok(handler);
    assert.equal(handler(input, context), undefined, name);
  }
});
