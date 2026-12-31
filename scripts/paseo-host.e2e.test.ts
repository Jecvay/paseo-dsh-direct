import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, readdir } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import type { AgentJobsSummariesEvent, AgentJobsRosterEvent, AgentJobOutputEvent } from "../shared/background-jobs.js";
import type { ModelImportApplyResult, ModelImportPreview } from "../shared/model-import.js";
import { assertSupportedPaseoVersion, createFixture, hookPlugin, writeFixtureProfile } from "./paseo-host-fixture.js";

// Opt in explicitly. Dependencies must already be installed; this test never installs packages.
// PASEO_HOST_E2E=1 PASEO_HOST_SERVER=/absolute/@getpaseo/server npx --no-install tsx --test scripts/paseo-host.e2e.test.ts
const enabled = process.env.PASEO_HOST_E2E === "1";
const execute = promisify(execFile);
const HOUR = 60 * 60 * 1000;
const repo = path.resolve(import.meta.dirname, "..");

async function eventually<T>(description: string, check: () => Promise<T> | T, timeout = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result as NonNullable<T>;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${description}`);
}

// Dynamic imports keep the ordinary test suite independent of the heavyweight daemon package.
test("Paseo host and DSH runtime lifecycle", { skip: !enabled ? "set PASEO_HOST_E2E=1 and PASEO_HOST_SERVER to run" : process.platform !== "linux" ? "Linux /proc process cleanup required" : false, timeout: 180_000 }, async t => {
  const serverDir = process.env.PASEO_HOST_SERVER;
  assert.ok(serverDir && path.isAbsolute(serverDir), "PASEO_HOST_SERVER must name a preinstalled @getpaseo/server package");
  const pkg = JSON.parse(await readFile(path.join(serverDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@getpaseo/server");
  assertSupportedPaseoVersion(pkg.version);
  const resolve = createRequire(path.join(serverDir, "package.json"));
  const load = (specifier: string) => import(pathToFileURL(resolve.resolve(specifier)).href);
  const executable = process.env.PASEO_DSH_EXECUTABLE || "dsh";
  const { stdout: version } = await execute(executable, ["--version"]);
  assert.match(version.trim(), /^0\.4\./);
  t.diagnostic(`DSH ${version.trim()}, Paseo ${pkg.version}`);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-host-e2e-")));
  const oldEnv = { ...process.env };
  let daemon: any;
  let client: any;
  let driver: any;
  let cleanup: any;
  const jobSubscriptions = new AbortController();
  let fixture: Awaited<ReturnType<typeof createFixture>> | undefined;
  try {
    const home = path.join(root, "home");
    const dshHome = path.join(root, "dsh");
    const paseoHome = path.join(root, "paseo");
    const cwd = path.join(root, "workspace");
    // The plugin's own default profile: this scenario covers creation and use, not legacy adoption.
    const profile = path.join(dshHome, "profiles/paseo-dsh-direct");
    await Promise.all([home, paseoHome, cwd, profile].map(dir => mkdir(dir, { recursive: true })));
    // Remove inherited real credentials and DSH session context before starting any process.
    for (const key of Object.keys(process.env)) {
      if (/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|DSH_|PASEO_|^XDG_|^AWS_|^AZURE_|^GOOGLE_|^OPENAI_|^ANTHROPIC_|^DEEPSEEK_|^SSH_AUTH_SOCK$|^GPG_AGENT_INFO$|PROXY/i.test(key)) delete process.env[key];
    }
    // Keep both the Daemon and its child processes inside the temporary home.
    t.mock.method(os, "homedir", () => home);
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local/share"), XDG_CACHE_HOME: path.join(home, ".cache"), DSH_HOME: dshHome, PASEO_HOME: paseoHome, PASEO_DSH_EXECUTABLE: executable, DSH_PERMISSION_MODE: "danger-full-access", PASEO_HOST_FIXTURE_KEY: "synthetic-loopback-only" });
    if (path.isAbsolute(executable)) process.env.PATH = [path.dirname(executable), process.env.PATH].join(path.delimiter);
    fixture = await createFixture();
    await writeFixtureProfile(profile, fixture.url);
    const hookDir = path.join(root, "hook");
    const auditFile = path.join(root, "hooks.jsonl");
    await mkdir(hookDir);
    await writeFile(path.join(hookDir, "paseo-plugin.json"), JSON.stringify({ id: "fixture-hooks", requirements: { paseo: ">=0.16.0" } }));
    await writeFile(path.join(hookDir, "index.server.ts"), hookPlugin(fixture.url, auditFile));
    const [{ createPaseoDaemon }, { createPaseoClient }, { DaemonClient }, { default: pino }, { createIdleRuntimeCleanup }] = await Promise.all([
      load("@getpaseo/server"), load("@getpaseo/client"), load("@getpaseo/client/internal/daemon-client"), load("pino"), load(path.join(serverDir, "dist/server/server/agent/idle-runtime-cleanup/index.js")),
    ]);
    const logger = pino({ level: "silent" });
    daemon = await createPaseoDaemon({
      listen: "127.0.0.1:0", paseoHome, daemonVersion: pkg.version, corsAllowedOrigins: [], staticDir: root,
      agentStoragePath: path.join(paseoHome, "agents"), agentClients: {}, relayEnabled: false,
      browserToolsEnabled: false, mcpEnabled: true, mcpInjectIntoAgents: true, mcpDebug: false,
      idleRuntimeCleanup: false, pluginsEnabled: true,
      plugins: { "paseo-dsh-direct": { source: "directory", path: repo }, "fixture-hooks": { source: "directory", path: hookDir } },
      metadataGeneration: { providers: [] }, skillSelection: { mode: "custom", skills: [] },
    }, logger);
    await daemon.start();
    const listen = daemon.getListenTarget();
    assert.equal(listen?.type, "tcp");
    const url = `ws://127.0.0.1:${listen.port}/ws`;
    client = createPaseoClient({ url, reconnect: { enabled: false }, logger });
    driver = new DaemonClient({ url, clientId: "paseo-host-test-driver", reconnect: { enabled: false }, logger });
    await Promise.all([client.connect(), driver.connect()]);
    const plugins = await driver.listPlugins();
    assert.equal(plugins.find((p: any) => p.id === "paseo-dsh-direct")?.status, "running", JSON.stringify(plugins));
    assert.equal(plugins.find((p: any) => p.id === "fixture-hooks")?.status, "running", JSON.stringify(plugins));
    t.diagnostic("both plugin subprocesses compiled and running");
    await client.providers.refresh({ providers: ["dsh-pi"] });
    const models = await client.providers.listModels("dsh-pi");
    assert.ok(!models.error, models.error);
    const model = models.models.find((m: any) => m.id.includes("fixture"));
    assert.ok(model, JSON.stringify(models));
    const desktop = path.join(dshHome, "profiles/desktop");
    await mkdir(desktop);
    const sourceFile = path.join(desktop, "cordis.patch.yml");
    const sourcePatch = JSON.stringify([{ id: "llm-pi-ai", config: { providers: {
      imported: {
        api: "openai-completions", baseURL: `${fixture.url}/v1`, apiKeyEnv: "PASEO_HOST_FIXTURE_KEY",
        models: [{ id: "import-one" }, { id: "import-two" }],
      },
    } } }]);
    await writeFile(sourceFile, sourcePatch);
    const targetFile = path.join(profile, "cordis.patch.yml");
    const originalTarget = await readFile(targetFile, "utf8");
    const importRpc = (method: string, input: object) => driver.invokePluginRpc("paseo-dsh-direct", `model-import.${method}`, input);
    const preview: ModelImportPreview = await importRpc("preview", {});
    assert.equal(preview.supported, true, preview.reason);
    assert.equal(preview.providers.find(provider => provider.id === "imported")?.status, "new");
    assert.equal(await readFile(targetFile, "utf8"), originalTarget);
    const imported: ModelImportApplyResult = await importRpc("apply", {
      profile: preview.profile, revision: preview.revision, selection: [{ id: "imported", models: ["import-one"] }],
    });
    assert.equal(imported.changed, true);
    await importRpc("refresh", {});
    const refreshed = await client.providers.listModels("dsh-pi");
    assert.ok(!refreshed.error, refreshed.error);
    const ids = refreshed.models.map((item: { id: string }) => item.id);
    assert.ok(ids.includes("imported/import-one"), JSON.stringify(ids));
    assert.ok(!ids.includes("imported/import-two"));
    assert.equal(await readFile(sourceFile, "utf8"), sourcePatch);
    t.diagnostic("Desktop import RPCs updated the Paseo catalog with the selected model");
    const agent = await client.agents.create({ cwd, title: "isolated fixture", config: { provider: `dsh-pi/${model.id}`, modeId: "standard" } });
    const run = async (text: string) => {
      const result = await agent.run(text, { timeoutMs: 30_000 });
      assert.equal(result.status, "idle", JSON.stringify(result));
      return result;
    };
    await run("fixture-first");
    const candidate = () => daemon.agentManager.getRuntimeCleanupCandidates().find((c: any) => c.agentId === agent.id);
    await eventually("real idle runtime can stop", async () => await candidate()?.canStopRuntime?.());
    const nativeId = candidate().sessionId;
    assert.ok(nativeId);
    const tools = fixture.requests.at(-1).tools.map((tool: any) => tool.function.name);
    // The agent.session_open hook MCP servers and per-agent tools reach
    // the Direct provider through the existing session.open config path.
    assert.ok(tools.includes("mcp__fixture_external__echo"), `session_open MCP missing: ${tools.join(", ")}`);
    assert.ok(tools.includes("mcp__paseo__fixture_agent_echo"), `per-agent tool missing: ${tools.join(", ")}`);
    t.diagnostic("hook-injected MCP server and per-agent tool reached the model");
    t.diagnostic(`idle safety probe passed; native session identity captured`);
    let now = Date.now();
    cleanup = createIdleRuntimeCleanup({ enabled: true, runtimes: () => daemon.agentManager.getRuntimeCleanupCandidates(), logger, now: () => now, schedule: () => () => {} });
    async function observeJobs<T>(method: string, input: object) {
      const subscription = driver.observePluginRpc("paseo-dsh-direct", method, input, { signal: jobSubscriptions.signal });
      let latest: T | undefined;
      subscription.subscribe({
        snapshot() {},
        update(message: { type: string; payload: { event: T } }) {
          if (message.type === "plugin.rpc.event") latest = message.payload.event;
        },
      });
      await subscription.ready;
      return () => latest;
    }
    const summaries = await observeJobs<AgentJobsSummariesEvent>("dsh.jobs.summaries", {});
    const roster = await observeJobs<AgentJobsRosterEvent>("dsh.jobs.agent", { agentId: agent.id });
    // A real DSH background bash job remains active after the main turn returns idle.
    let launchJob = true;
    fixture.script(() => launchJob
      ? (launchJob = false, { tool: tools.find((name: string) => /(?:^|__)bash$/.test(name)), args: { description: "Print once and wait for cancellation", command: "echo background-started; sleep 90", run_in_background: true } })
      : { text: "background-started" });
    await run("fixture-background-job");
    assert.equal(await candidate().canStopRuntime(), false, "idle main agent with a running DSH job cannot stop");
    now += HOUR + 1;
    const vetoed = await cleanup.sweep();
    assert.deepEqual(vetoed.failures, []);
    assert.deepEqual(vetoed.collected, []);
    assert.equal(candidate().sessionId, nativeId);
    const summary = await eventually("live Jobs summary", () => summaries()?.summaries.find(item => item.agentId === agent.id && item.activeCount === 1));
    const liveJob = await eventually("running shell job", () => {
      const state = roster();
      return state?.state === "ready" ? state.jobs.find(job => job.status === "running") : undefined;
    });
    const target = { agentId: agent.id, runtimeId: summary.runtimeId, jobId: liveJob.id };
    const output = await observeJobs<AgentJobOutputEvent>("dsh.jobs.output", target);
    await eventually("live shell output", () => output()?.text.includes("background-started"));
    assert.deepEqual(await driver.invokePluginRpc("paseo-dsh-direct", "dsh.jobs.stop", target), { outcome: "requested" });
    await eventually("stopped job reaches terminal state", () => {
      const state = roster();
      return state?.state === "ready" && state.jobs.some(job => job.id === liveJob.id && job.status === "killed");
    });
    t.diagnostic("Jobs subscriptions delivered the count, running job, live output and killed state");
    // Collect the actual DSH job output through its model-visible tool.
    let collectJob = true;
    fixture.script(body => {
      if (!collectJob) return { text: "background-collected" };
      collectJob = false;
      assert.ok(JSON.stringify(body.messages).includes(liveJob.id), "DSH returned the same job ID to the model and Paseo");
      return { tool: tools.find((name: string) => /(?:^|__)job_output$/.test(name)), args: { job_id: liveJob.id, wait: true } };
    });
    await run("fixture-collect-job");
    await eventually("completed background job allows stop", () => candidate().canStopRuntime());
    const grace = await cleanup.sweep();
    assert.deepEqual(grace.collected, [], "veto release starts a fresh idle hour");
    now += HOUR + 1;
    const collected = await cleanup.sweep();
    assert.deepEqual(collected.failures, []);
    assert.equal(collected.collected[0]?.sessionId, nativeId);
    await run("fixture-after-collection");
    assert.equal(candidate().sessionId, nativeId);
    const reloaded = await agent.reload();
    assert.ok(reloaded);
    assert.equal(candidate().sessionId, nativeId);
    await run("fixture-after-reload");
    const hooks = (await readFile(auditFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(hooks.some(hook => hook.reason === "create"));
    assert.ok(hooks.some(hook => hook.reason === "resume"));
    assert.ok(hooks.some(hook => hook.reason === "refresh"));
    t.diagnostic("one-hour sweep collected runtime; prompt and reload retained native session identity");

    assert.ok(tools.includes("todo_write"));
    const statuses = ["in_progress", "completed"];
    fixture.script(() => {
      const status = statuses.shift();
      return status
        ? { tool: "todo_write", args: { todos: [{ content: "Check", status }] } }
        : { text: "fixture-todo-complete" };
    });
    await run("fixture-todo");
    const timelineItems = async () =>
      (await agent.timeline.refetch({ limit: 200 })).entries.map((entry: any) => entry.item);
    const assertTodo = (items: any[], label: string) => {
      const snapshots = items.filter(item => item.type === "todo")
        .map(item => item.items.map((entry: any) => [entry.text, entry.status]));
      assert.deepEqual(snapshots, [[["Check", "in_progress"]], [["Check", "completed"]]], label);
      assert.ok(!items.some(item => item.type === "tool_call" && item.name === "todo_write"), label);
    };
    assertTodo(await timelineItems(), "live todo");
    assert.ok(await agent.reload());
    assertTodo(await timelineItems(), "reloaded todo");
    t.diagnostic("todo_write progress and completion projected to native todo items without duplicate tool cards, including after reload");

    const compactRequestsBefore = fixture.requests.length;
    const delayMs = 31_500;
    fixture.script(() => ({ text: "fixture compacted summary", delayMs }));
    const compactStarted = Date.now();
    const compactResult = await agent.run("/compact", { timeoutMs: 65_000 });
    const compactElapsed = Date.now() - compactStarted;
    assert.equal(compactResult.status, "idle", JSON.stringify(compactResult));
    assert.equal(fixture.requests.length, compactRequestsBefore + 1, "compaction must issue one real model request");
    assert.match(JSON.stringify(fixture.requests.at(-1)?.messages), /fixture-first/, "compaction must include session history");
    assert.ok(compactElapsed >= delayMs, `compaction finished before the delayed response: ${compactElapsed}ms`);
    const compacted = await timelineItems();
    assert.ok(compacted.some((item: any) => item.type === "compaction" && item.status === "completed" && item.trigger === "manual"), "manual compaction must complete in the timeline");
    assertTodo(compacted, "after compaction");
    t.diagnostic(`long /compact made one real delayed model request and completed in ${compactElapsed}ms with the task retained`);
    assert.ok(fixture.requests.length >= 3);
  } finally {
    jobSubscriptions.abort();
    const closes = await Promise.allSettled([
      Promise.resolve().then(() => cleanup?.close()),
      Promise.resolve().then(() => client?.close()),
      Promise.resolve().then(() => driver?.close()),
    ]);
    closes.push(...await Promise.allSettled([
      Promise.resolve().then(() => daemon?.stop()),
      Promise.resolve().then(() => fixture?.close()),
    ]));
    // Terminate any descendant left by a failed assertion before deleting its isolated home.
    const isolatedHome = path.join(root, "dsh");
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      const env = await readFile(`/proc/${entry}/environ`).catch(() => Buffer.alloc(0));
      if (env.toString().split("\0").includes(`DSH_HOME=${isolatedHome}`)) {
        try { process.kill(Number(entry), "SIGKILL"); } catch {}
      }
    }
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env, oldEnv);
    assert.equal(await realpath(root), root);
    assert.equal(path.dirname(root), await realpath(tmpdir()));
    assert.ok(path.basename(root).startsWith("paseo-host-e2e-"));
    await rm(root, { recursive: true, force: true });
    const failures = closes.filter(result => result.status === "rejected");
    assert.equal(failures.length, 0, "isolated resources must close successfully");
  }
});
