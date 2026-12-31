import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { apply, parseRequest } from "./bridge.js";
import { BridgeService, missingHostSurface, validateAnswers } from "./service.js";
import type {
  HostAgent,
  HostContext,
  HostEvents,
  HostServices,
  HostSession,
  McpServerHandles,
} from "./host.js";
import type {
  BridgeNotifications,
  DshSessionEvent,
} from "../../shared/bridge-protocol.js";

function fixture(
  options: Pick<
    Partial<HostServices>,
    | "commands"
    | "skills"
    | "attachments"
    | "systemPrompt"
    | "sessionProjections"
    | "sessionQuery"
    | "settings"
    | "configEditor"
    | "jobs"
    | "goals"
    | "agentTeams"
    | "schedule"
    | "llm"
    | "agentDefaultModel"
  > & { throwAgentTeams?: boolean; lightweight?: boolean } = {},
  mcpServers?: McpServerHandles,
) {
  const listeners = new Map<keyof HostEvents, Array<(...args: any[]) => unknown>>();
  const notifications: Array<{
    method: keyof BridgeNotifications;
    params: unknown;
  }> = [];
  let disposeCount = 0;
  const followups: unknown[] = [];
  const steerMessages: Array<{ id: string }> = [];
  let created: HostAgent | undefined;
  let createGate = Promise.resolve();
  const models = { provider: "configured", model: "test" };
  const services: HostServices = {
    settings: options.settings,
    configEditor: options.configEditor,
    agents: {
      get: () => created,
      list: () => (created ? [created] : []),
      isOwnedBy: () => false,
      async create(options) {
        await createGate;
        let currentModel = options.agentOptions;
        const agent: HostAgent = {
          id: options.sessionId!,
          ctx,
          inbox: { nextTurn: [], nextStep: [] },
          model: {
            current: () => currentModel,
            select: (value) => { currentModel = value; },
          },
          status: "idle",
          session: {
            id: options.sessionId!,
            header: { id: options.sessionId!, createdAt: 1, cwd: "/tmp" },
            snapshotEvents: () => [],
            requestHeader: () => undefined,
            append: () => undefined,
          },
          followup: (message) => {
            followups.push(message);
          },
          steer: (message) => {
            steerMessages.push(message as { id: string });
          },
          cancel: () => undefined,
          whenIdle: async () => {
            const activityDone = Promise.resolve();
            let activity: Promise<void>;
            do { await (activity = activityDone); } while (activity !== activityDone);
          },
        };
        created = agent;
        await options.setup(ctx, agent);
        return {
          agent,
          dispose: async () => {
            disposeCount++;
            created = undefined;
          },
        };
      },
      resume: async () => {
        throw new Error("Unexpected resume");
      },
    },
    sessionQuery: options.sessionQuery ?? {
      listSessions: async () => [],
      readSession: async () => {
        throw new Error("Unexpected read");
      },
      observeSession: async () => {
        throw new Error("Unexpected observation");
      },
    },
    agentPresets: {
      list: async () => [{ id: "standard" }],
      resolve: async () => ({ id: "standard" }),
      mount: async () => undefined,
      select: async () => "standard",
      defaultId: "standard",
    },
    llm: options.llm ?? {
      listProviders: () => [{ id: "broken" }, { id: "configured" }],
      listModels: async (provider: string) => {
        if (provider === "broken") throw new Error("No credential");
        return [{ id: "test" }];
      },
    },
    agentDefaultModel: options.agentDefaultModel ?? { currentSelection: () => models },
    sessionProjections: options.sessionProjections,
    approval: {},
    permissionPresets: undefined,
    commands: options.commands,
    jobs: "jobs" in options ? options.jobs : { list: () => [] },
    goals: options.goals,
    agentTeams: options.agentTeams,
    schedule: options.schedule,
    skills: options.skills,
    attachments: options.attachments,
    systemPrompt: options.systemPrompt,
    userQuestions: {},
    sessionTitle: undefined,
    appReady: undefined,
    appExit: undefined,
  };
  const ctx: HostContext = {
    get: (name) => {
      if (name === "agentTeams" && options.throwAgentTeams)
        throw new Error("service missing");
      return services[name];
    },
    on: (event, listener) => {
      const list = listeners.get(event) ?? [];
      list.push(listener as (...args: any[]) => unknown);
      listeners.set(event, list);
      return () => {
        const index = list.indexOf(listener as (...args: any[]) => unknown);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect: () => undefined,
  };
  const bridge = new BridgeService(
    ctx,
    (method, params) => notifications.push({ method, params }),
    "/tmp/paseo-dsh-test-images",
    undefined, undefined, mcpServers,
    {
      lightweight: options.lightweight === true,
    },
  );
  return {
    ctx,
    bridge,
    notifications,
    followups,
    steerMessages,
    get agent() {
      return created!;
    },
    get disposeCount() {
      return disposeCount;
    },
    blockCreate(promise: Promise<void>) {
      createGate = promise;
    },
    listener<K extends keyof HostEvents>(event: K): HostEvents[K] {
      const list = listeners.get(event) ?? [];
      return ((...args: any[]) => {
        let last: unknown;
        for (const fn of list) last = fn(...args);
        return last;
      }) as HostEvents[K];
    },
  };
}

test("one unavailable model provider does not prevent profile initialization", async () => {
  const f = fixture();
  const result = await f.bridge.handle("bridge.initialize");
  assert.equal(result.catalog.models.length, 1);
  assert.equal(result.catalog.models[0]?.provider, "configured");
  await f.bridge.shutdown();
});

test("catalog omits an unadvertised default model and opens new sessions on an advertised one", async () => {
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "deepseek-official" }, { id: "deepseek-account", name: "DeepSeek Account" }],
      listModels: async (provider) => provider === "deepseek-account"
        ? [{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }, { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }]
        : [],
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "deepseek-official", model: "deepseek-flash" }) },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.deepEqual(result.catalog.models.map((model) => model.id), [
    "deepseek-account/deepseek-v4-pro",
    "deepseek-account/deepseek-v4.1-flash",
  ]);
  assert.deepEqual(result.catalog.defaultModel, { provider: "deepseek-account", model: "deepseek-v4-pro" });
  assert.equal(result.catalog.defaultModelFallback, true);
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "account-default" });
  assert.deepEqual(opened.model, { provider: "deepseek-account", model: "deepseek-v4-pro" });
  await f.bridge.shutdown();
});

test("catalog keeps an advertised configured default and its reasoning effort", async () => {
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "account" }],
      listModels: async () => [{ id: "large" }, { id: "small" }],
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "account", model: "small", reasoningEffort: "high" }) },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.deepEqual(result.catalog.defaultModel, { provider: "account", model: "small", reasoningEffort: "high" });
  assert.equal(result.catalog.defaultModelFallback, undefined);
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "configured-default" });
  assert.deepEqual(opened.model, { provider: "account", model: "small", reasoningEffort: "high" });
  await f.bridge.shutdown();
});

test("catalog prefers another model from the configured provider and drops its old effort", async () => {
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "account" }, { id: "kimi-platform" }],
      listModels: async (provider) => provider === "kimi-platform"
        ? [{ id: "kimi-k2-6" }, { id: "kimi-k2-7" }]
        : [{ id: "deepseek-v4-pro" }],
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "kimi-platform", model: "removed", reasoningEffort: "high" }) },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.deepEqual(result.catalog.defaultModel, { provider: "kimi-platform", model: "kimi-k2-6" });
  assert.equal(result.catalog.defaultModelFallback, true);
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "same-provider-fallback" });
  assert.deepEqual(opened.model, { provider: "kimi-platform", model: "kimi-k2-6" });
  await f.bridge.shutdown();
});

test("empty advertised catalog has no default and rejects a new session", async () => {
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "deepseek-official" }],
      listModels: async () => [],
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "deepseek-official", model: "deepseek-flash" }) },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.deepEqual(result.catalog.models, []);
  assert.equal(result.catalog.defaultModel, undefined);
  assert.equal(result.catalog.defaultModelFallback, undefined);
  await assert.rejects(
    f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "no-model" }),
    /no available model/,
  );
  await f.bridge.shutdown();
});

test("catalog forwards reasoning efforts and each model's default effort", async () => {
  const efforts = [
    { id: "off", name: "Off" },
    { id: "high", name: "High" },
  ];
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "account" }],
      listModels: async () => [{ id: "chat" }],
      resolveModelInfo: async () => ({ reasoning: { efforts, defaultEffort: "high" } }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "account", model: "chat" }) },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.deepEqual(result.catalog.models[0]?.reasoningEfforts, efforts);
  assert.equal(result.catalog.models[0]?.defaultEffort, "high");
  assert.deepEqual(result.catalog.defaultModel, { provider: "account", model: "chat" });
  assert.equal(result.catalog.defaultModelFallback, undefined);
  await f.bridge.shutdown();
});

test("session.open resolves the catalog default without a prior bridge.initialize", async () => {
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "account" }],
      listModels: async () => [{ id: "chat-a" }, { id: "chat-b" }],
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "ghost", model: "ghost-model" }) },
  });
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "before-initialize" });
  assert.deepEqual(opened.model, { provider: "account", model: "chat-a" });
  await f.bridge.shutdown();
});

test("an explicit session model does not build the catalog before bridge.initialize", async () => {
  let listModelsCalls = 0;
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "account" }],
      listModels: async () => {
        listModelsCalls += 1;
        return [];
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "ghost", model: "ghost-model" }) },
  });
  const explicit = { provider: "custom", model: "chosen" };
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "explicit", model: explicit });
  assert.deepEqual(opened.model, explicit);
  assert.equal(listModelsCalls, 0);
  await f.bridge.shutdown();
});

test("resume preserves an unadvertised saved model and falls back to the catalog default only when absent", async () => {
  const saved = { provider: "legacy", model: "retired" };
  let projection: { values?: { modelSelection?: { next?: typeof saved } } } = {
    values: { modelSelection: { next: saved } },
  };
  let listModelsCalls = 0;
  const f = fixture({
    llm: {
      listProviders: () => [{ id: "account" }],
      listModels: async () => {
        listModelsCalls += 1;
        return [{ id: "chat-a" }];
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: "ghost", model: "ghost-model" }) },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => { throw new Error("restoring a model should not reread the entire log"); },
      observeSession: async () => ({
        projections: projection,
        [Symbol.dispose]: () => undefined,
      }),
    },
  });
  const agents = f.ctx.get("agents");
  agents.resume = options => agents.create({ ...options, sessionId: options.resumeSessionId });
  const resumed = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "stored", resume: true });
  assert.deepEqual(resumed.model, saved);
  assert.equal(listModelsCalls, 0);
  projection = {};
  const fallback = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "stored-no-model", resume: true });
  assert.deepEqual(fallback.model, { provider: "account", model: "chat-a" });
  assert.equal(listModelsCalls, 1);
  await f.bridge.shutdown();
});

test("lightweight bridge initialization skips subagent writes and catalog discovery", async () => {
  let mutated = 0;
  let listed = 0;
  const f = fixture({
    lightweight: true,
    settings: {
      documentPath: "/test/cordis.patch.yml",
      describe: () => [{ ns: "subagent-model-selection-settings", revision: 0,
        value: { enabled: false, allowedModels: [] } }],
      mutate: async () => { mutated++; },
    },
    configEditor: { configuration: () => [{ entry: {
      options: { id: "subagent-model-selection-settings", config: {} },
    } }] },
    llm: {
      listProviders: () => [{ id: "configured" }],
      listModels: async () => { listed++; return [{ id: "test" }]; },
    },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.deepEqual(result.catalog, { models: [], presets: [] });
  assert.equal(mutated, 0);
  assert.equal(listed, 0);
  await f.bridge.shutdown();
});

test("model import bridge methods are routed and unsafe profiles degrade to unsupported", async () => {
  const f = fixture();
  const preview = await f.bridge.handle("model-import.preview");
  assert.equal(preview.supported, false);
  assert.match(preview.reason ?? "", /writable model provider settings/);
  await assert.rejects(
    f.bridge.handle("model-import.apply", { profile: "paseo-dsh-direct", revision: "r", selection: [] }),
    /model-import-invalid:/,
  );
  const parsed = parseRequest(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "model-import.apply",
    params: { profile: "paseo-dsh-direct", revision: "r", selection: [] },
  }));
  assert.equal(parsed.method, "model-import.apply");
  await f.bridge.shutdown();
});

test("missing optional settings leave initialization and normal sessions usable", async () => {
  const f = fixture();
  await f.bridge.handle("bridge.initialize");
  assert.equal((await f.bridge.handle("subagent.settings.read")).supported, false);
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "without-settings" });
  await f.bridge.shutdown();
});

test("failed subagent initialization is visible to settings but does not block normal sessions", async (t) => {
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
  const f = fixture({
    settings: {
      documentPath: "/test/cordis.patch.yml",
      describe: () => [{ ns: "subagent-model-selection-settings", revision: 0,
        value: { enabled: false, allowedModels: [] } }],
      mutate: async () => { throw new Error("disk full"); },
    },
    configEditor: { configuration: () => [{ entry: {
      options: { id: "subagent-model-selection-settings", config: {} },
    } }] },
  });
  const result = await f.bridge.handle("bridge.initialize");
  assert.equal(result.catalog.models.length, 1);
  assert.match(String(errors[0]?.[0]), /initialization failed: disk full/);
  await assert.rejects(f.bridge.handle("subagent.settings.read"), /initialization failed: disk full/);
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "settings-failed" });
  await f.bridge.shutdown();
});

test("bridge initializes subagent settings and exposes atomic read/save RPCs", async () => {
  let raw: Record<string, unknown> = {};
  let revision = 0;
  let writes = 0;
  const f = fixture({
    settings: {
      documentPath: "/test/cordis.patch.yml",
      describe: () => [{ ns: "subagent-model-selection-settings", revision,
        value: { enabled: false, allowedModels: [], ...raw }, user: raw }],
      mutate: async (_ns, ops, expectedRevision) => {
        assert.equal(expectedRevision, revision);
        for (const op of ops) raw = { ...raw, [op.path[0]!]: op.value };
        revision++;
        writes++;
      },
    },
    configEditor: { configuration: () => [{ entry: {
      options: { id: "subagent-model-selection-settings", config: raw },
    } }] },
  });
  await f.bridge.handle("bridge.initialize");
  const read = await f.bridge.handle("subagent.settings.read");
  assert.deepEqual(read.selection, {
    enabled: true, allowedModels: [{ provider: "configured", model: "test" }],
  });
  assert.deepEqual(read.failedProviders, ["broken"]);
  const saved = await f.bridge.handle("subagent.settings.save", {
    profile: read.profile, revision: read.revision, selection: { enabled: false, allowedModels: [] },
  });
  assert.deepEqual(saved.selection, { enabled: false, allowedModels: [] });
  await f.bridge.handle("bridge.initialize");
  assert.equal(writes, 2);
  await f.bridge.shutdown();
});

test("shutdown waits for an in-flight open and releases its owned handle", async () => {
  const f = fixture();
  let release!: () => void;
  f.blockCreate(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const opening = f.bridge.handle("session.open", {
    cwd: "/tmp",
    sessionId: "only-owner",
  });
  await assert.rejects(
    f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "only-owner" }),
    /already open/,
  );
  const rejection = assert.rejects(opening, /shutting down/);
  const shutdown = f.bridge.shutdown();
  release();
  await Promise.all([rejection, shutdown]);
  assert.equal(f.disposeCount, 1);
});

test("approval answers settle once; closing also withdraws pending questions", async () => {
  const f = fixture();
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "owned" });
  const decision = f.listener("approval/request")(
    { agent: f.agent, toolName: "bash" },
    async () => "unavailable",
  );
  const request = f.notifications.find(
    (item) => item.method === "interaction.request",
  )!.params as BridgeNotifications["interaction.request"];
  await assert.rejects(
    f.bridge.handle("interaction.respond", {
      requestId: request.requestId,
      outcome: "allow-always",
    }),
    /Invalid approval/,
  );
  await f.bridge.handle("interaction.respond", {
    requestId: request.requestId,
    outcome: "allowed-once",
  });
  assert.equal(await decision, "allowed-once");
  await assert.rejects(
    f.bridge.handle("interaction.respond", {
      requestId: request.requestId,
      outcome: "allowed-once",
    }),
    /no longer pending/,
  );
  const question = f.listener("user-questions/request")(
    { agent: f.agent, questions: [{ id: "q", question: "Choose" }] },
    async () => ({ answers: [] }),
  );
  const cancelled = assert.rejects(question, {
    name: "UserQuestionError", code: "ASK_CANCELLED", message: "Question cancelled",
  });
  const questionRequest = f.notifications
    .filter((item) => item.method === "interaction.request")
    .at(-1)!.params as BridgeNotifications["interaction.request"];
  await f.bridge.handle("interaction.respond", {
    requestId: questionRequest.requestId,
    outcome: "rejected",
  });
  await cancelled;
  const abandonedQuestion = f.listener("user-questions/request")(
    { agent: f.agent, questions: [{ id: "q2", question: "Choose again" }] },
    async () => ({ answers: [] }),
  );
  const abandoned = assert.rejects(abandonedQuestion, /cancelled/);
  await f.bridge.handle("session.close", { sessionId: "owned" });
  await abandoned;
  assert.equal(f.disposeCount, 1);
  await f.bridge.shutdown();
});

test("aborted questions preserve the native cancellation error before and during the wait", async () => {
  const f = fixture();
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "owned" });
  try {
    for (const alreadyAborted of [true, false]) {
      const controller = new AbortController();
      if (alreadyAborted) controller.abort();
      const question = f.listener("user-questions/request")(
        { agent: f.agent, signal: controller.signal, questions: [{ id: "q", question: "Choose" }] },
        async () => ({ answers: [] }),
      );
      const cancelled = assert.rejects(question, {
        name: "UserQuestionError", code: "ASK_CANCELLED", message: "Question cancelled",
      });
      controller.abort();
      await cancelled;
    }
    assert.equal(f.notifications.filter((item) => item.method === "interaction.closed").length, 1);
  } finally { await f.bridge.shutdown(); }
});

test("input validation rejects malformed RPC values without acquiring a session", async () => {
  const f = fixture();
  await assert.rejects(
    f.bridge.handle("session.open", { cwd: "/tmp", resume: "true" }),
    /resume must be boolean/,
  );
  await assert.rejects(
    f.bridge.handle("session.open", {
      cwd: "/tmp",
      model: { provider: "x", model: "y", reasoningEffort: 3 },
    }),
    /Invalid model/,
  );
  assert.equal(f.disposeCount, 0);
  assert.throws(
    () =>
      validateAnswers(
        [{ id: "q", question: "?", options: [{ label: "yes" }] }],
        [{ id: "q", selected: ["forged"] }],
      ),
    /Invalid question answer/,
  );
  validateAnswers(
    [{ id: "q", question: "?" }],
    [{ id: "q", selected: [], custom: "custom answer" }],
  );
  await f.bridge.shutdown();
});

test("restores the native pending model and changes it through the running agent", async () => {
  const model = { provider: "p", model: "chosen" };
  const f = fixture({
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => { throw new Error("restoring a model should not reread the entire log"); },
      observeSession: async () => ({
        projections: { values: { modelSelection: { next: model } } },
        [Symbol.dispose]: () => undefined,
      }),
    },
  });
  const agents = f.ctx.get("agents");
  agents.resume = options => agents.create({ ...options, sessionId: options.resumeSessionId });
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "stored", resume: true });
  assert.deepEqual(opened.model, model);
  const updated = { provider: "p", model: "next" };
  await f.bridge.handle("session.configure", { sessionId: opened.sessionId, model: updated });
  assert.deepEqual(f.agent.model.current(), updated);
  f.agent.model.select(model);
  const current = await f.bridge.handle("session.configure", { sessionId: opened.sessionId });
  assert.deepEqual(current.model, model);
  await f.bridge.shutdown();
});

test("advertises Agent Teams support and applies teamMode on open and configure", async () => {
  const calls: Array<{ id: string; enabled: boolean }> = [];
  let enabled = false;
  const f = fixture({
    agentTeams: {
      isEnabled: () => enabled,
      setEnabled: async (agent, value) => {
        calls.push({ id: String(agent.id), enabled: value });
        enabled = value;
      },
    },
  });
  const initialized = await f.bridge.handle("bridge.initialize");
  assert.equal(initialized.capabilities.teamMode, true);
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "teams", teamMode: true });
  assert.equal(opened.teamMode, true);
  assert.deepEqual(calls, [{ id: "teams", enabled: true }]);
  const configured = await f.bridge.handle("session.configure", { sessionId: "teams", teamMode: false });
  assert.equal(configured.teamMode, false);
  assert.deepEqual(calls, [
    { id: "teams", enabled: true },
    { id: "teams", enabled: false },
  ]);
  await f.bridge.shutdown();
});

test("reports no Agent Teams capability and rejects teamMode without the service", async () => {
  const f = fixture();
  const initialized = await f.bridge.handle("bridge.initialize");
  assert.equal(initialized.capabilities.teamMode, false);
  await assert.rejects(
    f.bridge.handle("session.open", { cwd: "/tmp", teamMode: true }),
    /Agent Teams are unavailable in this profile/,
  );
  await assert.rejects(
    f.bridge.handle("session.open", { cwd: "/tmp", teamMode: false }),
    /Agent Teams are unavailable in this profile/,
  );
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp" });
  assert.equal("teamMode" in opened, false);
  const { sessionId } = opened;
  assert.equal("teamMode" in (await f.bridge.handle("session.configure", { sessionId })), false);
  await assert.rejects(
    f.bridge.handle("session.configure", { sessionId, teamMode: true }),
    /Agent Teams are unavailable in this profile/,
  );
  await assert.rejects(
    f.bridge.handle("session.configure", { sessionId, teamMode: false }),
    /Agent Teams are unavailable in this profile/,
  );
  await assert.rejects(
    f.bridge.handle("session.open", { cwd: "/tmp", teamMode: "yes" }),
    /teamMode must be boolean/,
  );
  await assert.rejects(
    f.bridge.handle("session.configure", { sessionId, teamMode: "yes" }),
    /teamMode must be boolean/,
  );
  await f.bridge.shutdown();
});

test("treats a throwing Agent Teams lookup as unavailable", async () => {
  const f = fixture({ throwAgentTeams: true });
  const initialized = await f.bridge.handle("bridge.initialize");
  assert.equal(initialized.capabilities.teamMode, false);
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "no-teams" });
  assert.equal("teamMode" in opened, false);
  await assert.rejects(
    f.bridge.handle("session.configure", { sessionId: "no-teams", teamMode: true }),
    /Agent Teams are unavailable in this profile/,
  );
  await f.bridge.shutdown();
});

test("slash commands merge registered commands with user-invocable skills", async () => {
  const executed: string[] = [];
  const f = fixture({
    commands: {
      list: () => [
        { name: "compact", description: "Compact history" },
        { name: "goal", description: "Set a goal", input: { hint: "objective" } },
      ],
      execute: async (_agent, line) => {
        executed.push(line);
        return line.startsWith("/compact")
          ? { result: { kind: "success", text: "Compacted 3 history items." } }
          : undefined;
      },
    },
    skills: {
      list: async () => [
        { name: "review", description: "Review code", invocation: { userInvocable: true } },
        { name: "internal", description: "Model only", invocation: { userInvocable: false } },
        { name: "compact", description: "Shadowed", invocation: { userInvocable: true } },
      ],
    },
  });
  const { sessionId } = await f.bridge.handle("session.open", { cwd: "/tmp" });
  const { commands } = await f.bridge.handle("session.commands", { sessionId });
  assert.deepEqual(commands, [
    { name: "compact", description: "Compact history", kind: "command" },
    { name: "goal", description: "Set a goal", argumentHint: "objective", kind: "command" },
    { name: "review", description: "Review code", kind: "skill" },
  ]);
  assert.deepEqual(
    await f.bridge.handle("session.command", { sessionId, name: "compact", arguments: "" }),
    { kind: "success", text: "Compacted 3 history items.", running: false },
  );
  await assert.rejects(
    f.bridge.handle("session.command", { sessionId, name: "missing", arguments: "x y" }),
    /Unknown DSH command: \/missing/,
  );
  assert.deepEqual(executed, ["/compact", "/missing x y"]);
  await f.bridge.shutdown();
});

test("prompt images and files become durable DSH attachment blocks in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-dsh-file-"));
  const file = join(dir, "notes.txt");
  await writeFile(file, "hello");
  const saved: string[] = [];
  const f = fixture({
    attachments: {
      saveImage: async (input) => {
        saved.push(`image:${input.mediaType}:${Buffer.from(input.data).toString()}`);
        return { attachmentId: "img-1" };
      },
      saveFile: async (input) => {
        saved.push(`file:${input.name}:${Buffer.from(input.data).toString()}`);
        return { attachmentId: "file-1", name: input.name };
      },
    },
  });
  const { sessionId } = await f.bridge.handle("session.open", { cwd: "/tmp" });
  await f.bridge.handle("session.prompt", {
    sessionId,
    content: [
      { type: "text", text: "look" },
      { type: "image", mediaType: "image/png", data: Buffer.from("png").toString("base64") },
      { type: "file", path: file },
    ],
  });
  assert.deepEqual(saved, ["image:image/png:png", "file:notes.txt:hello"]);
  assert.deepEqual((f.followups[0] as { content: unknown }).content, [
    { type: "text", text: "look" },
    { type: "image", attachment: { attachmentId: "img-1" } },
    { type: "file", attachment: { attachmentId: "file-1", name: "notes.txt" } },
  ]);
  await assert.rejects(
    f.bridge.handle("session.prompt", {
      sessionId,
      content: [{ type: "image", mediaType: "image/bmp", data: "AA==" }],
    }),
    /Unsupported image type/,
  );
  await f.bridge.shutdown();
});

test("preapproves only calls whose captured definition belongs to the mounted MCP server", async () => {
  const sections: unknown[] = [];
  const definition = {};
  const mounted = new Map([["paseo", { registers: (tool: object) => tool === definition }]]);
  const f = fixture({ systemPrompt: { section: (entry) => sections.push(entry) } }, mounted);
  const name = "mcp__paseo__create_agent";
  const mcp = { server: "paseo", tool: "create_agent" };
  const { sessionId } = await f.bridge.handle("session.open", {
    cwd: "/tmp", systemPrompt: "Paseo rules", preapprovedTools: [mcp, { server: "paseo__extra", tool: "read" }],
  });
  assert.deepEqual(sections, [{ name: "paseo:system-prompt", order: 10100, text: "Paseo rules" }]);
  const approve = f.listener("approval/request");
  const gate = f.listener("tools/pre-execute");
  const ask = async () => ({ kind: "ask" });
  const signal = new AbortController().signal;
  const exec = { agent: f.agent, callId: "verified", name, definition, signal };
  await gate(exec, ask);
  assert.deepEqual(f.notifications.find((n) => n.method === "session.mcp_tool")?.params,
    { sessionId, callId: "verified", name, mcp });
  assert.equal(await approve({ ...exec, toolName: name }, async () => "unavailable"), "allowed-once");

  const loader = { ...exec, callId: "remote-loader", name: "mcp__paseo__load_tools" };
  await gate(loader, ask);
  assert.deepEqual(f.notifications.at(-1)?.params, {
    sessionId, callId: loader.callId, name: loader.name, mcp: { server: "paseo", tool: "load_tools" },
  });

  // A tool named extra__read on paseo has the same public name as read on paseo__extra.
  const collision = { ...exec, callId: "collision", name: "mcp__paseo__extra__read" };
  await gate(collision, ask);
  const ungranted = approve({ ...collision, toolName: collision.name }, async () => "unavailable");
  const collisionRequest = f.notifications.at(-1)?.params as { requestId: string; mcp: unknown };
  assert.deepEqual(collisionRequest.mcp, { server: "paseo", tool: "extra__read" });
  await f.bridge.handle("interaction.respond", { requestId: collisionRequest.requestId, outcome: "rejected" });
  assert.equal(await ungranted, "rejected");
  for (const [callId, toolName, registered] of [
    ["foreign", name, false], ["plain", "bash", false], ["other-signal", name, true],
    ["hashed", "mcp__paseo__tool_0123456789ab", true],
  ] as const) {
    await gate({ ...exec, callId, name: toolName, definition: registered ? definition : {} }, ask);
    const pending = approve({
      agent: f.agent, callId, toolName, signal: callId === "other-signal" ? new AbortController().signal : signal,
    }, async () => "unavailable");
    const notification = f.notifications.at(-1);
    assert.equal(notification?.method, "interaction.request");
    const request = notification?.params as { requestId: string; mcp?: unknown };
    assert.equal(request.mcp, undefined);
    await f.bridge.handle("interaction.respond", { requestId: request.requestId, outcome: "rejected" });
    assert.equal(await pending, "rejected");
  }
  await f.bridge.handle("session.close", { sessionId });
  await f.bridge.shutdown();
});

test("the handshake lists host services and methods the DSH does not provide", async () => {
  const f = fixture();
  assert.equal((await f.bridge.handle("bridge.initialize")).missing, undefined);
  const services: Record<string, unknown> = {
    agents: { get() {}, create() {} },
    sessionQuery: { listSessions() {}, readSession() {}, observeSession() {} },
    agentPresets: { list() {}, resolve() {}, mount() {}, select() {} },
  };
  const ctx = { get: (name: string) => services[name], on: () => () => {}, effect: () => undefined };
  const missing = missingHostSurface(ctx as unknown as HostContext);
  assert.deepEqual(missing, ["agents.resume", "llm"]);
  const bridge = new BridgeService(
    ctx as unknown as HostContext,
    () => undefined,
    "/tmp/paseo-dsh-test-images",
  );
  const result = await bridge.handle("bridge.initialize");
  assert.deepEqual(result.missing, missing);
  assert.deepEqual(result.catalog.models, []);
});

test("token projections become session usage without repeating an unchanged fold", async () => {
  const listeners: Array<(session: unknown, key: string) => void> = [];
  let values: Partial<Record<string, unknown>> = {};
  const f = fixture({
    sessionProjections: {
      snapshot: () => ({ values }),
      onChanged: (listener) => {
        listeners.push(listener as (session: unknown, key: string) => void);
        return () => undefined;
      },
    },
  });
  const { sessionId } = await f.bridge.handle("session.open", { cwd: "/tmp" });
  assert.equal(listeners.length, 1, "the bridge subscribes to the projection change feed");
  const fire = (key: string) => listeners[0]!({ id: sessionId }, key);
  const usage = () =>
    f.notifications
      .filter((n) => n.method === "session.usage")
      .map((n) => n.params as { sessionId: string; usage: Record<string, number> });

  // The units materialize at zero before any provider usage lands.
  values = {
    tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    contextPressure: { contextWindow: 262144 },
  };
  fire("tokenUsage");
  assert.deepEqual(usage(), [], "a warm-up fold carrying no measured token is not sent");

  values = {
    tokenUsage: { uncachedInputTokens: 4923, cacheReadTokens: 21120, cacheWriteTokens: 120, outputTokens: 51 },
    contextPressure: { contextWindow: 262144, pressureTokens: 13076 },
  };
  fire("tokenUsage");
  assert.deepEqual(usage(), [
    {
      sessionId,
      usage: {
        inputTokens: 4923,
        cachedInputTokens: 21120,
        cacheWriteTokens: 120,
        outputTokens: 51,
        contextWindowUsedTokens: 13076,
        contextWindowMaxTokens: 262144,
      },
    },
  ]);

  fire("contextPressure");
  assert.equal(usage().length, 1, "an unchanged fold is not re-sent");
  fire("sessionStats");
  assert.equal(usage().length, 1, "a projection the bridge does not track publishes nothing");

  values = {
    tokenUsage: { uncachedInputTokens: 5000, cacheReadTokens: 30000, cacheWriteTokens: 140, outputTokens: 60 },
    contextPressure: { contextWindow: 262144, pressureTokens: 14000 },
  };
  fire("tokenUsage");
  assert.equal(usage().length, 2, "a changed fold is sent");

  await f.bridge.handle("session.close", { sessionId });
  fire("tokenUsage");
  assert.equal(usage().length, 2, "a closed session publishes nothing");
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId });
  fire("tokenUsage");
  assert.equal(usage().length, 3, "a reopened session starts from a fresh fold");

  await f.bridge.handle("session.close", { sessionId });
  await f.bridge.shutdown();
});

test("usage drops stopped projections while publishing the other unit", async () => {
  for (const stopped of ["tokenUsage", "contextPressure"]) {
    const f = fixture({
      sessionProjections: {
        snapshot: () => ({
          values: { tokenUsage: { outputTokens: 50 }, contextPressure: { projectedTokens: 100 } },
          meta: { [stopped]: { error: true } },
        }),
        onChanged: () => () => undefined,
      },
    });
    const opened = await f.bridge.handle("session.open", { cwd: "/tmp" });
    assert.deepEqual(opened.usage, { replacePrevious: true, ...(stopped === "tokenUsage" ? { contextWindowUsedTokens: 100 } : { outputTokens: 50 }) });
    await f.bridge.shutdown();
  }
});

test("session.open returns the whole-session token totals already folded", async () => {
  const f = fixture({
    sessionProjections: {
      snapshot: () => ({
        values: {
          tokenUsage: {
            uncachedInputTokens: 4923,
            cacheReadTokens: 21120,
            cacheWriteTokens: 7,
            outputTokens: 51,
          },
          contextPressure: { contextWindow: 262144, pressureTokens: 13076 },
        },
      }),
      onChanged: () => () => undefined,
    },
  });
  const opened = await f.bridge.handle("session.open", { cwd: "/tmp" });
  assert.deepEqual(opened.usage, {
    inputTokens: 4923,
    cachedInputTokens: 21120,
    cacheWriteTokens: 7,
    outputTokens: 51,
    contextWindowUsedTokens: 13076,
    contextWindowMaxTokens: 262144,
  });
  await f.bridge.handle("session.close", { sessionId: opened.sessionId });
  await f.bridge.shutdown();
});

test("context usage prefers the compaction projection over the raw prompt size", async () => {
  const listeners: Array<(session: unknown, key: string) => void> = [];
  let values: Partial<Record<string, unknown>> = {};
  const f = fixture({
    sessionProjections: {
      snapshot: () => ({ values }),
      onChanged: (listener) => {
        listeners.push(listener as (session: unknown, key: string) => void);
        return () => undefined;
      },
    },
  });
  const { sessionId } = await f.bridge.handle("session.open", { cwd: "/tmp" });
  const fire = (key: string) => listeners[0]!({ id: sessionId }, key);
  const used = () =>
    f.notifications
      .filter((n) => n.method === "session.usage")
      .map(
        (n) =>
          (n.params as { usage: { contextWindowUsedTokens?: number } }).usage
            .contextWindowUsedTokens,
      );

  // After a compaction dsh 0.2.1+ projects the prompt size down without
  // waiting for the next request's provider-reported usage.
  values = {
    tokenUsage: { uncachedInputTokens: 4923, cacheReadTokens: 21120, cacheWriteTokens: 120, outputTokens: 51 },
    contextPressure: {
      contextWindow: 262144,
      pressureTokens: 382221,
      projectedTokens: 24979,
    },
  };
  fire("contextPressure");
  assert.deepEqual(used(), [24979]);

  // dsh before 0.2.1 writes no shadow price, so only the raw prompt size exists.
  values = {
    tokenUsage: { uncachedInputTokens: 4923, cacheReadTokens: 21120, cacheWriteTokens: 120, outputTokens: 51 },
    contextPressure: { contextWindow: 262144, pressureTokens: 382221 },
  };
  fire("contextPressure");
  assert.deepEqual(used(), [24979, 382221]);

  await f.bridge.handle("session.close", { sessionId });
  await f.bridge.shutdown();
});

test("session.list folds titles only for the rows it returns and caches them", async () => {
  const headers = [
    { id: "old", createdAt: 1, cwd: "/repo" },
    { id: "new", createdAt: 3, cwd: "/repo" },
    { id: "mid", createdAt: 2, cwd: "/elsewhere" },
  ];
  const folds: string[][] = [];
  const f = fixture({
    sessionQuery: {
      listSessions: async () => headers.map((header) => ({ header })),
      readSession: async () => {
        throw new Error("Unexpected read");
      },
      observeSession: async () => {
        throw new Error("Unexpected observation");
      },
      async readTitleSnapshots(ids) {
        folds.push(ids);
        return ids.map((id) => ({
          status: "fulfilled" as const,
          value: { title: { title: `title ${id}` } },
        }));
      },
    },
  });

  // cwd and limit run before the fold, newest first: only the returned row is decoded.
  const listed = await f.bridge.handle("session.list", { cwd: "/repo", limit: 1 });
  assert.deepEqual(listed.sessions, [
    { id: "new", createdAt: 3, cwd: "/repo", title: "title new" },
  ]);
  assert.deepEqual(folds, [["new"]]);

  // The cached title is not decoded again; only unknown rows are read.
  const second = await f.bridge.handle("session.list", { cwd: "/repo", limit: 2 });
  assert.deepEqual(
    second.sessions.map((session) => session.id),
    ["new", "old"],
  );
  assert.deepEqual(folds, [["new"], ["old"]]);
});

test("a title query folds every title once and then filters from the cache", async () => {
  const headers = [
    { id: "old", createdAt: 1, cwd: "/repo" },
    { id: "live", createdAt: 9, cwd: "/repo", title: "Live header" },
    { id: "mid", createdAt: 2, cwd: "/repo" },
  ];
  const folds: string[][] = [];
  const f = fixture({
    sessionQuery: {
      listSessions: async () => headers.map((header) => ({ header })),
      readSession: async () => {
        throw new Error("Unexpected read");
      },
      observeSession: async () => {
        throw new Error("Unexpected observation");
      },
      async readTitleSnapshots(ids) {
        folds.push(ids);
        return ids.map((id) => ({
          status: "fulfilled" as const,
          value: { title: { title: `title ${id}` } },
        }));
      },
    },
  });

  const byTitle = await f.bridge.handle("session.list", { query: "TITLE OLD" });
  assert.deepEqual(
    byTitle.sessions.map((session) => session.id),
    ["old"],
  );
  assert.deepEqual([folds.at(0), folds.at(-1)], [["old", "mid"], ["old", "mid"]], "the live header title is not folded");

  // The second query answers from the cache without touching the logs again.
  const byId = await f.bridge.handle("session.list", { query: "mid" });
  assert.deepEqual(
    byId.sessions.map((session) => session.id),
    ["mid"],
  );
  assert.equal(folds.length, 1);
});

test("session.list rejects a malformed window", async () => {
  const f = fixture();
  await assert.rejects(
    f.bridge.handle("session.list", { limit: 0 }),
    /limit must be a positive integer/,
  );
  await assert.rejects(
    f.bridge.handle("session.list", { query: 42 }),
    /query must be a string/,
  );
});

test("session.can_stop_runtime parses on the wire and tracks bridge interactions and subagent runs", async () => {
  const parsed = parseRequest(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "session.can_stop_runtime",
      params: { sessionId: "s-1" },
    }),
  );
  assert.equal(parsed.method, "session.can_stop_runtime");

  const f = fixture();
  await f.bridge.handle("session.open", { sessionId: "s-1", cwd: "/tmp" });
  assert.deepEqual(
    await f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" }),
    { canStop: true },
  );

  // An in-flight subagent run (external or awaiting settlement notice) vetoes stop.
  f.listener("subagent/start")({
    runId: "run-1",
    id: "child-ext",
    local: false,
  });
  assert.deepEqual(
    await f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" }),
    { canStop: false },
  );
  f.listener("subagent/end")({
    runId: "run-1",
    id: "child-ext",
    local: false,
  });
  assert.deepEqual(
    await f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" }),
    { canStop: true },
  );

  // A pending approval interaction vetoes stop until answered.
  const approval = f.listener("approval/request")(
    {
      agent: f.agent,
      toolName: "bash",
    },
    async () => "unavailable",
  );
  assert.deepEqual(
    await f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" }),
    { canStop: false },
  );
  const requestId = (f.notifications.at(-1)?.params as { requestId: string })
    .requestId;
  await f.bridge.handle("interaction.respond", {
    requestId,
    outcome: "allowed-once",
  });
  await approval;
  assert.deepEqual(
    await f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" }),
    { canStop: true },
  );
});

test("session.can_stop_runtime observes subagent admission while schedule lookup awaits", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let release!: (rows: unknown[]) => void;
  const listed = new Promise<unknown[]>((resolve) => { release = resolve; });
  const f = fixture({ schedule: { catalog: () => { entered(); return listed; } } });
  await f.bridge.handle("session.open", { sessionId: "s-1", cwd: "/tmp" });
  const query = f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" });
  await started;
  const run = { runId: "late-external", id: "external", local: false };
  f.listener("subagent/start")(run);
  release([]);
  assert.deepEqual(await query, { canStop: false });
  f.listener("subagent/end")(run);
  assert.deepEqual(
    await f.bridge.handle("session.can_stop_runtime", { sessionId: "s-1" }),
    { canStop: true },
  );
});

test("tool images defer complete notification params while ordinary events stay plain", async () => {
  const f = fixture({
    attachments: {
      saveImage: async () => ({}),
      saveFile: async () => ({}),
      readImage: async () => ({ ref: {}, data: new Uint8Array([1]) }),
    },
  });
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "images" });

  const listener = f.listener("session/event");
  const ordinary = { type: "turn/start", seq: 8, time: 999, data: { turn: 1 } };
  listener(f.agent.session, ordinary);
  assert.deepEqual(f.notifications.at(-1), {
    method: "session.event",
    params: { sessionId: "images", event: ordinary, images: [] },
  });
  listener(f.agent.session, {
    type: "tool/result",
    seq: 9,
    time: 1_000,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: "tool",
        toolCallId: "call-1",
        source: { kind: "tool", callId: "call-1" },
        content: [
          { type: "text", text: "<type>image</type>" },
          {
            type: "image",
            attachment: {
              attachmentId: `sha256:${"a".repeat(64)}`,
              mediaType: "image/png",
              bytes: 1,
              width: 1,
              height: 1,
            },
          },
        ],
      },
    },
  });

  const notification = f.notifications.at(-1)!;
  assert.equal(notification.method, "session.event");
  assert.ok(notification.params instanceof Promise);
  const params = await notification.params as BridgeNotifications["session.event"];
  assert.equal(params.sessionId, "images");
  assert.equal(params.event.seq, 9);
  assert.ok(Array.isArray(params.images));
  assert.equal(params.images.length, 1);
  await f.bridge.shutdown();
});

test("bridge output resolves image params before serializing and before a later RPC response", { timeout: 5_000 }, async (t) => {
  let releaseImage!: () => void;
  const imageGate = new Promise<void>((resolve) => { releaseImage = resolve; });
  let listCalled!: () => void;
  const listing = new Promise<void>((resolve) => { listCalled = resolve; });
  const f = fixture({
    attachments: {
      saveImage: async () => ({}),
      saveFile: async () => ({}),
      readImage: async () => { await imageGate; return { ref: {}, data: new Uint8Array([1]) }; },
    },
    sessionQuery: {
      listSessions: async () => { listCalled(); return []; },
      readSession: async () => { throw new Error("Unexpected read"); },
      observeSession: async () => { throw new Error("Unexpected observation"); },
    },
  });
  // Reuse the host fixture with apply's own BridgeService and output path.
  await f.bridge.shutdown();
  const imagesDir = await mkdtemp(join(tmpdir(), "paseo-bridge-output-"));
  const input = new PassThrough();
  const records: Array<{ id?: number; method?: string; params?: BridgeNotifications["session.event"] }> = [];
  let opened!: () => void;
  const openResponse = new Promise<void>((resolve) => { opened = resolve; });
  let listed!: () => void;
  const listResponse = new Promise<void>((resolve) => { listed = resolve; });
  const output = new Writable({
    write(chunk, _encoding, done) {
      const record = JSON.parse(chunk.toString());
      records.push(record);
      if (record.id === 1) opened();
      if (record.id === 2) listed();
      done();
    },
  });
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const stdout = Object.getOwnPropertyDescriptor(process, "stdout")!;
  const argv = process.argv;
  let ready!: () => void;
  let dispose: (() => void | Promise<void>) | undefined;
  t.after(async () => {
    releaseImage();
    try {
      await dispose?.();
    } finally {
      Object.defineProperty(process, "stdin", stdin);
      Object.defineProperty(process, "stdout", stdout);
      process.argv = argv;
      input.destroy();
      output.destroy();
      await rm(imagesDir, { recursive: true, force: true });
    }
  });
  Object.defineProperty(process, "stdin", { configurable: true, value: input });
  Object.defineProperty(process, "stdout", { configurable: true, value: output });
  // The synthetic host has no installed DSH module closure to resolve.
  process.argv = [];
  await apply({
    ...f.ctx,
    get: ((name: keyof HostServices) => {
      if (name === "appReady") return { onReady: (listener: () => void) => { ready = listener; return () => undefined; } };
      if (name === "appExit") return () => undefined;
      return f.ctx.get(name);
    }) as HostContext["get"],
    effect: (callback) => { dispose = callback(); },
  }, { imagesDir });
  process.argv = argv;
  ready();
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.open", params: { sessionId: "images", cwd: "/tmp" } })}\n`);
  await openResponse;

  f.listener("session/event")(f.agent.session, {
    type: "tool/result", seq: 9, time: 1_000,
    data: { message: { role: "tool", content: [{
      type: "image",
      attachment: { attachmentId: `sha256:${"e".repeat(64)}`, mediaType: "image/png", bytes: 1, width: 1, height: 1 },
    }] } },
  });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session.list", params: {} })}\n`);
  await listing;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(records.some((record) => record.id === 2), false);
  assert.equal(records.some((record) => record.method === "session.event"), false);

  releaseImage();
  await listResponse;
  const event = records.at(-2)!;
  assert.equal(event.method, "session.event");
  assert.equal(event.params?.sessionId, "images");
  assert.equal(event.params?.event.seq, 9);
  assert.ok(Array.isArray(event.params?.images));
  assert.deepEqual(event.params.images, [{ index: 0, status: "ready", path: join(imagesDir, `${"e".repeat(64)}.png`) }]);
  assert.equal(records.at(-1)?.id, 2);
});

test("bridge frames stdin on LF and resumes it for a later apply", { timeout: 5_000 }, async (t) => {
  const f = fixture();
  await f.bridge.shutdown();
  const framesDir = await mkdtemp(join(tmpdir(), "paseo-bridge-frames-"));
  const input = new PassThrough();
  const records: Array<{ id?: number | null }> = [];
  let wanted: number | null = null;
  let resolveWanted: (() => void) | undefined;
  const output = new Writable({
    write(chunk, _encoding, done) {
      const record = JSON.parse(chunk.toString()) as { id?: number | null };
      records.push(record);
      if (record.id === wanted) {
        resolveWanted?.();
        resolveWanted = undefined;
      }
      done();
    },
  });
  const waitFor = (id: number): Promise<void> => {
    wanted = id;
    return new Promise<void>((resolve) => { resolveWanted = resolve; });
  };
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const stdout = Object.getOwnPropertyDescriptor(process, "stdout")!;
  const argv = process.argv;
  let dispose: (() => void | Promise<void>) | undefined;
  t.after(async () => {
    try {
      await dispose?.();
    } finally {
      Object.defineProperty(process, "stdin", stdin);
      Object.defineProperty(process, "stdout", stdout);
      process.argv = argv;
      input.destroy();
      output.destroy();
      await rm(framesDir, { recursive: true, force: true });
    }
  });
  Object.defineProperty(process, "stdin", { configurable: true, value: input });
  Object.defineProperty(process, "stdout", { configurable: true, value: output });
  const start = async (): Promise<() => void | Promise<void>> => {
    let ready!: () => void;
    let stop!: () => void | Promise<void>;
    // The synthetic host has no installed DSH module closure to resolve.
    process.argv = [];
    await apply({
      ...f.ctx,
      get: ((name: keyof HostServices) => {
        if (name === "appReady") return { onReady: (listener: () => void) => { ready = listener; return () => undefined; } };
        if (name === "appExit") return () => undefined;
        return f.ctx.get(name);
      }) as HostContext["get"],
      effect: (callback) => { stop = callback(); },
    }, { imagesDir: framesDir });
    process.argv = argv;
    ready();
    return stop;
  };

  dispose = await start();
  const first = waitFor(7);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "bridge.initialize", params: { note: "a\u2028b\u2029c" } })}\n`);
  await first;
  assert.equal(records.filter((record) => record.id === 7).length, 1);
  assert.equal(records.some((record) => record.id === null), false);
  await dispose();
  // Disposal pauses stdin so the host can drain; a later apply() must resume it.
  assert.equal(input.isPaused(), true);

  dispose = await start();
  const second = waitFor(9);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "bridge.initialize" })}\n`);
  await second;
  assert.equal(records.filter((record) => record.id === 9).length, 1);
});

test("session.read materializes tool-result images onto historical events", async () => {
  const historicalEvent: DshSessionEvent = {
    type: "tool/result",
    seq: 12,
    time: 1_000,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: "tool",
        toolCallId: "call-history",
        source: { kind: "tool", callId: "call-history" },
        content: [
          { type: "text", text: "<type>image</type>" },
          {
            type: "image",
            attachment: {
              attachmentId: `sha256:${"b".repeat(64)}`,
              mediaType: "image/png",
              bytes: 1,
              width: 1,
              height: 1,
              name: "history.png",
            },
          },
        ],
      },
    },
  };
  const f = fixture({
    attachments: {
      saveImage: async () => ({}),
      saveFile: async () => ({}),
      readImage: async () => ({ ref: {}, data: new Uint8Array([1]) }),
    },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async (sessionId) => ({
        session: { id: sessionId, createdAt: 1, cwd: "/tmp" },
        events: [
          historicalEvent,
          { ...historicalEvent, seq: 14, surfaceOp: { op: "replace", startSeq: 12, endSeq: 12 } },
        ],
        inheritedEventCount: 0,
      }),
      observeSession: async () => ({
        projections: { values: { agentPreset: "standard" } },
        [Symbol.dispose]: () => undefined,
      }),
    },
  });

  const snapshot = await f.bridge.handle("session.read", { sessionId: "resumed-1" });
  assert.equal(snapshot.events.length, 2);
  assert.equal(snapshot.events[1]?.images, undefined);
  assert.equal(snapshot.events[0]?.images?.length, 1);
  assert.equal(snapshot.events[0]?.images?.[0]?.status, "ready");
  if (snapshot.events[0]?.images?.[0]?.status === "ready") {
    assert.equal(snapshot.events[0].images[0].name, "history.png");
  }
  await f.bridge.shutdown();
});

test("tracks subagent child sessions, filters inherited fork events and collects subagent snapshots on resume", async () => {
  const childEvents: DshSessionEvent[] = [
    {
      type: "user/message",
      seq: 0,
      time: 1,
      data: { id: "inherited-parent-msg", source: { kind: "user" }, content: [{ type: "text", text: "parent seed" }] },
    },
    {
      type: "session/end-seed",
      seq: 1,
      time: 2,
      data: { inherited: true },
    },
    {
      type: "agent-preset/selected",
      seq: 2,
      time: 3,
      data: { agentPreset: "explore" },
    },
    {
      type: "subagent/descriptor",
      seq: 3,
      time: 4,
      data: { version: 3, mode: "continuable", provider: "fork", label: "Inspect auth" },
    },
    {
      type: "user/message",
      seq: 4,
      time: 5,
      data: { id: "child-msg", source: { kind: "user" }, content: [{ type: "text", text: "Check auth.ts" }] },
    },
  ];
  const rootHistory: DshSessionEvent[] = [
    {
      type: "subagent/catalog",
      seq: 0,
      time: 10,
      data: { version: 0, childId: "child-persisted", childCreatedAt: 10, mode: "continuable", label: "Inspect auth" },
    },
  ];
  let projectionHook: ((session: HostSession, key: string) => void) | undefined;
  const f = fixture({
    sessionProjections: {
      snapshot: () => ({ values: { tokenUsage: { uncachedInputTokens: 120, outputTokens: 30 } } }),
      onChanged: (listener) => {
        projectionHook = (session, key) => listener(session, key, undefined, 1);
        return () => undefined;
      },
    },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async (sessionId) => {
        if (sessionId === "root-resume") {
          return {
            session: { id: "root-resume", createdAt: 1, cwd: "/tmp" },
            events: rootHistory,
            inheritedEventCount: 0,
          };
        }
        if (sessionId === "child-persisted") {
          return {
            session: {
              id: "child-persisted",
              createdAt: 2,
              cwd: "/tmp/sub",
              parentSession: "root-resume",
              agentPreset: "standard",
            },
            events: childEvents,
            inheritedEventCount: 1,
          };
        }
        throw new Error(`Unexpected session read: ${sessionId}`);
      },
      observeSession: async () => ({
        projections: { values: { agentPreset: "standard" } },
        [Symbol.dispose]: () => undefined,
      }),
    },
  });
  f.ctx.get("agents").resume = async (options) => {
    const handle = await f.ctx.get("agents").create({
      ...options,
      sessionId: options.resumeSessionId,
    });
    handle.agent.session.snapshotEvents = () => rootHistory;
    return handle;
  };

  const opened = await f.bridge.handle("session.open", {
    sessionId: "root-resume",
    resume: true,
    cwd: "/tmp",
  });
  assert.deepEqual(opened.usage, { inputTokens: 120, outputTokens: 30 });
  assert.equal(opened.subagents?.length, 1);
  assert.deepEqual(opened.subagents?.[0], {
    sessionId: "child-persisted",
    parentSessionId: "root-resume",
    cwd: "/tmp/sub",
    agentPreset: "explore",
    label: "Inspect auth",
    provider: "fork",
    events: childEvents.slice(1),
  });

  const liveChildSession: HostSession = {
    id: "child-live",
    header: {
      id: "child-live",
      createdAt: 20,
      cwd: "/tmp",
      parentSession: "root-resume",
      agentPreset: "coder",
    },
    inheritedEventCount: 2,
    snapshotEvents: () => [],
    requestHeader: () => undefined,
    append: () => undefined,
  };
  f.listener("session/created")(liveChildSession);
  assert.deepEqual(f.notifications.at(-1), {
    method: "session.child",
    params: {
      sessionId: "child-live",
      parentSessionId: "root-resume",
      cwd: "/tmp",
      agentPreset: "coder",
    },
  });

  // Inherited seed events (seq < inheritedEventCount) are suppressed; child-owned events forward.
  f.listener("session/event")(liveChildSession, {
    type: "user/message",
    seq: 1,
    time: 21,
    data: { id: "seed", source: { kind: "user" }, content: [] },
  });
  assert.notEqual(f.notifications.at(-1)?.method, "session.event");

  const childOwnEvent: DshSessionEvent = {
    type: "subagent/descriptor",
    seq: 2,
    time: 22,
    data: { version: 3, mode: "continuable", provider: "fork", label: "Write tests" },
  };
  f.listener("session/event")(liveChildSession, childOwnEvent);
  assert.deepEqual(f.notifications.at(-1), {
    method: "session.event",
    params: { sessionId: "child-live", event: childOwnEvent, images: [] },
  });

  // Child token usage must not publish as root usage.
  const countBeforeUsage = f.notifications.length;
  projectionHook?.(liveChildSession, "tokenUsage");
  assert.equal(f.notifications.length, countBeforeUsage);

  // Closing the root session stops forwarding child events.
  await f.bridge.handle("session.close", { sessionId: "root-resume" });
  const countAfterClose = f.notifications.length;
  f.listener("session/event")(liveChildSession, {
    type: "turn/start",
    seq: 3,
    time: 23,
    data: { turn: 1 },
  });
  assert.equal(f.notifications.length, countAfterClose);
  await f.bridge.shutdown();
});

test("side conversations do not publish child tracks or route approvals to their parent", async () => {
  const f = fixture();
  const { sessionId } = await f.bridge.handle("session.open", { cwd: "/tmp" });
  const side = {
    ...f.agent.session,
    id: "side",
    header: { id: "side", createdAt: 2, parentSession: sessionId, origin: "side" },
  };
  f.listener("session/created")(side);
  assert.equal(f.notifications.some(item => item.method === "session.child"), false);
  let passed = false;
  await f.listener("approval/request")(
    { agent: { ...f.agent, id: side.id, session: side }, toolName: "read", callId: "side-call" },
    async () => { passed = true; return "rejected"; },
  );
  assert.equal(passed, true);
  await f.bridge.shutdown();
});

test("rejects unrelated children and side conversations during replay", async () => {
  const rootHistory: DshSessionEvent[] = [{
    type: "subagent/catalog",
    seq: 0,
    time: 1,
    data: { version: 0, childId: "unrelated-child", childCreatedAt: 1, mode: "continuable" },
  }, {
    type: "subagent/catalog",
    seq: 1,
    time: 2,
    data: { version: 0, childId: "side", childCreatedAt: 1, mode: "continuable" },
  }];
  const f = fixture({
    sessionQuery: {
      listSessions: async () => [],
      readSession: async (sessionId) => ({
        session: {
          id: sessionId,
          createdAt: 1,
          cwd: "/tmp",
          ...(sessionId === "unrelated-child" ? { parentSession: "different-root" } : {}),
          ...(sessionId === "side" ? { parentSession: "root-resume", origin: "side" } : {}),
        },
        events: sessionId === "root-resume" ? rootHistory : [],
        inheritedEventCount: 0,
      }),
      observeSession: async () => ({
        projections: { values: { agentPreset: "standard" } },
        [Symbol.dispose]: () => undefined,
      }),
    },
  });
  f.ctx.get("agents").resume = async (options) => {
    const handle = await f.ctx.get("agents").create({
      ...options,
      sessionId: options.resumeSessionId,
    });
    handle.agent.session.snapshotEvents = () => rootHistory;
    return handle;
  };

  const opened = await f.bridge.handle("session.open", {
    sessionId: "root-resume",
    resume: true,
    cwd: "/tmp",
  });
  assert.deepEqual(opened.subagents, undefined);
  await f.bridge.shutdown();
});

test("tags the committed steer user/message with the host client id exactly once", async () => {
  const f = fixture();
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "s-steer" });
  const listener = f.listener("session/event");

  const result = await f.bridge.handle("session.steer", {
    sessionId: "s-steer",
    content: [{ type: "text", text: "one" }],
    clientMessageId: "client-one",
  });
  const firstId = f.steerMessages.at(-1)!.id;
  assert.equal(result.messageId, firstId);
  const event = { type: "user/message", seq: 5, time: 1, data: { id: firstId, source: { kind: "user" }, content: [{ type: "text", text: "one" }] } };
  listener(f.agent.session, event as never);
  assert.deepEqual(f.notifications.at(-1), {
    method: "session.event",
    params: { sessionId: "s-steer", event, images: [], clientMessageId: "client-one" },
  });

  // The correlation is consumed: a repeated projection of the same event is untagged.
  listener(f.agent.session, event as never);
  assert.deepEqual(f.notifications.at(-1), {
    method: "session.event",
    params: { sessionId: "s-steer", event, images: [] },
  });
  await f.bridge.shutdown();
});

test("keeps identical steer texts separate and leaves an unsteered user message untagged", async () => {
  const f = fixture();
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "s-steer" });
  const listener = f.listener("session/event");
  await f.bridge.handle("session.steer", { sessionId: "s-steer", content: [{ type: "text", text: "same" }], clientMessageId: "c-a" });
  const a = f.steerMessages.at(-1)!.id;
  await f.bridge.handle("session.steer", { sessionId: "s-steer", content: [{ type: "text", text: "same" }], clientMessageId: "c-b" });
  const b = f.steerMessages.at(-1)!.id;
  assert.notEqual(a, b);

  // An unrelated native user message that shares the text is not tagged.
  const plain = { type: "user/message", seq: 7, time: 2, data: { id: "native-plain", source: { kind: "user" }, content: [{ type: "text", text: "same" }] } };
  listener(f.agent.session, plain as never);
  assert.deepEqual(f.notifications.at(-1), { method: "session.event", params: { sessionId: "s-steer", event: plain, images: [] } });

  for (const [nativeId, clientMessageId] of [
    [a, "c-a"],
    [b, "c-b"],
  ] as const) {
    const event = { type: "user/message", seq: 8, time: 3, data: { id: nativeId, source: { kind: "user" }, content: [{ type: "text", text: "same" }] } };
    listener(f.agent.session, event as never);
    assert.equal((f.notifications.at(-1)!.params as { clientMessageId?: string }).clientMessageId, clientMessageId);
  }
  await f.bridge.shutdown();
});

test("forgets a steer correlation when DSH discards the queued message", async () => {
  const f = fixture();
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "s-steer" });
  const listener = f.listener("session/event");
  const commit = (id: string, text: string, seq: number) => {
    const event = { type: "user/message", seq, time: seq, data: { id, source: { kind: "user" }, content: [{ type: "text", text }] } };
    listener(f.agent.session, event as never);
    return { event, clientMessageId: (f.notifications.at(-1)!.params as { clientMessageId?: string }).clientMessageId };
  };

  // Positive control: a steer whose correlation is intact is tagged.
  await f.bridge.handle("session.steer", { sessionId: "s-steer", content: [{ type: "text", text: "keep" }], clientMessageId: "c-keep" });
  assert.equal(commit(f.steerMessages.at(-1)!.id, "keep", 8).clientMessageId, "c-keep");

  // A steer DSH discarded before committing is never tagged.
  await f.bridge.handle("session.steer", { sessionId: "s-steer", content: [{ type: "text", text: "drop" }], clientMessageId: "c-drop" });
  const droppedId = f.steerMessages.at(-1)!.id;
  f.listener("agent/inbox/discarded")({ agent: f.agent, message: { id: droppedId } });
  assert.equal(commit(droppedId, "drop", 9).clientMessageId, undefined);
  await f.bridge.shutdown();
});

test("leaves a steer without a clientMessageId untagged", async () => {
  const f = fixture();
  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "s-steer" });
  await f.bridge.handle("session.steer", { sessionId: "s-steer", content: [{ type: "text", text: "no-id" }] });
  const id = f.steerMessages.at(-1)!.id;
  const event = { type: "user/message", seq: 6, time: 5, data: { id, source: { kind: "user" }, content: [{ type: "text", text: "no-id" }] } };
  f.listener("session/event")(f.agent.session, event as never);
  assert.deepEqual(f.notifications.at(-1), { method: "session.event", params: { sessionId: "s-steer", event, images: [] } });
  await f.bridge.shutdown();
});

test("bridge parses and serves session.jobs.list, session.jobs.output, session.jobs.kill and coalesced session.jobs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const method of ["session.jobs.list", "session.jobs.output", "session.jobs.kill"] as const) {
    const parsed = parseRequest(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { sessionId: "s-1" } }));
    assert.equal(parsed.method, method);
  }

  type JobRecord = {
    id: string;
    kind: string;
    label: string;
    owner?: string;
    status: "running" | "stopping" | "completed" | "killed" | "failed";
    progress?: string;
    detail?: string;
    startedAt: number;
    finishedAt?: number;
    chunks: Array<{ at: number; text: string; channel?: string; gapBefore?: true }>;
  };
  const records = new Map<string, JobRecord>();
  const eventListeners = new Set<(event: any) => void>();
  const killedCalls: Array<{ id: string; caller?: string; reason?: string }> = [];
  const readAtCalls: Array<{ id: string; from: number; caller?: string }> = [];
  const toView = (job: JobRecord) => ({
    id: job.id,
    kind: job.kind,
    label: job.label,
    ...(job.owner !== undefined ? { owner: job.owner } : {}),
    status: job.status,
    ...(job.progress ? { progress: job.progress } : {}),
    ...(job.detail ? { detail: job.detail } : {}),
    startedAt: job.startedAt,
    ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    output: {
      total: job.chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"), 0),
      earliest: 0,
    },
  });
  const emitJobEvent = (event: any) => {
    for (const listener of eventListeners) listener(event);
  };

  const f = fixture({
    jobs: {
      list: (caller?: string) =>
        [...records.values()]
          .filter((job) => job.owner === undefined || job.owner === caller)
          .map(toView),
      get: (id: string, caller?: string) => {
        const job = records.get(id);
        if (!job) throw Object.assign(new Error("job not found"), { code: "JOB_NOT_FOUND" });
        if (job.owner !== undefined && job.owner !== caller) {
          throw Object.assign(new Error("foreign session"), { code: "JOB_FOREIGN_SESSION" });
        }
        return toView(job);
      },
      readAt: (id: string, from: number, caller?: string) => {
        readAtCalls.push({ id, from, caller });
        const job = records.get(id);
        if (!job || (job.owner !== undefined && job.owner !== caller)) {
          throw new Error("job not found");
        }
        const chunks = job.chunks.filter((chunk) => chunk.at + Buffer.byteLength(chunk.text, "utf8") > from);
        const total = job.chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"), 0);
        return { chunks, next: total, lossy: false };
      },
      kill: (id: string, caller?: string, reason?: string) => {
        killedCalls.push({ id, caller, reason });
        const job = records.get(id);
        if (!job || (job.owner !== undefined && job.owner !== caller)) {
          throw new Error("job not found");
        }
        if (job.status !== "running" && job.status !== "stopping") return "already-finished";
        job.status = "stopping";
        emitJobEvent({ type: "stopping", job: toView(job) });
        return "requested";
      },
      events: {
        subscribe: (_filter, listener) => {
          eventListeners.add(listener);
          return () => eventListeners.delete(listener);
        },
      },
    },
  });

  await f.bridge.handle("session.open", { cwd: "/tmp", sessionId: "root-jobs" });
  const initialList = await f.bridge.handle("session.jobs.list", { sessionId: "root-jobs" });
  assert.deepEqual(initialList, { supported: true, jobs: [] });

  const childSession: HostSession = {
    id: "child-jobs",
    header: { id: "child-jobs", createdAt: 2, cwd: "/tmp", parentSession: "root-jobs", agentPreset: "standard" },
    snapshotEvents: () => [],
    requestHeader: () => undefined,
    append: () => undefined,
  };
  f.listener("session/created")(childSession);
  // Child agent-preset/selected updates fallback ownerLabel; root agent-preset/selected must not leak into childLabels.
  f.listener("session/event")(childSession, { type: "agent-preset/selected", seq: 1, time: 2, data: { agentPreset: "researcher" } });
  f.listener("session/event")(f.agent.session, { type: "agent-preset/selected", seq: 1, time: 2, data: { agentPreset: "root-preset" } });

  // A transient foreground bash command that registers and removes inside 100ms must not emit notifications.
  const transient: JobRecord = {
    id: "bash-fast",
    kind: "bash",
    label: "ls",
    owner: "root-jobs",
    status: "running",
    startedAt: 100,
    chunks: [],
  };
  records.set(transient.id, transient);
  emitJobEvent({ type: "registered", job: toView(transient) });
  records.delete(transient.id);
  emitJobEvent({ type: "removed", job: toView(transient) });
  t.mock.timers.tick(100);
  assert.equal(f.notifications.filter((n) => n.method === "session.jobs").length, 0);

  // Add root, subagent, shared, and foreign jobs; output events must stay quiet.
  records.set("bash-root", {
    id: "bash-root",
    kind: "bash",
    label: "npm run watch",
    owner: "root-jobs",
    status: "running",
    startedAt: 200,
    chunks: [{ at: 0, text: "ready\n", channel: "stdout" }],
  });
  records.set("bash-child", {
    id: "bash-child",
    kind: "bash",
    label: "pytest -q",
    owner: "child-jobs",
    status: "running",
    startedAt: 150,
    chunks: [],
  });
  records.set("bash-shared", {
    id: "bash-shared",
    kind: "bash",
    label: "shared indexer",
    status: "completed",
    detail: "exit code: 0",
    startedAt: 50,
    finishedAt: 90,
    chunks: [{ at: 0, text: "indexed\n", channel: "stdout" }],
  });
  records.set("bash-foreign", {
    id: "bash-foreign",
    kind: "bash",
    label: "other session",
    owner: "other-root",
    status: "running",
    startedAt: 10,
    chunks: [{ at: 0, text: "secret\n", channel: "stdout" }],
  });

  emitJobEvent({ type: "output", id: "bash-root", owner: "root-jobs", total: 6 });
  t.mock.timers.tick(100);
  assert.equal(f.notifications.filter((n) => n.method === "session.jobs").length, 0);

  emitJobEvent({ type: "registered", job: toView(records.get("bash-root")!) });
  t.mock.timers.tick(100);
  const pushed = f.notifications.filter((n) => n.method === "session.jobs");
  assert.equal(pushed.length, 1);
  const pushedJobs = (pushed[0]!.params as { sessionId: string; jobs: Array<{ id: string; ownerKind: string; ownerLabel?: string; canStop: boolean; canReadOutput: boolean }> }).jobs;
  assert.deepEqual(
    pushedJobs.map((j) => [j.id, j.ownerKind, j.ownerLabel, j.canStop, j.canReadOutput]),
    [
      ["bash-child", "subagent", "researcher", true, true],
      ["bash-root", "root", undefined, true, true],
      ["bash-shared", "shared", undefined, false, true],
    ],
  );

  // Add >20 newer settled jobs: list truncates to 20 settled, while single-job output/kill still finds older settled job via jobs.get.
  for (let i = 0; i < 22; i++) {
    records.set(`bash-old-${i}`, {
      id: `bash-old-${i}`,
      kind: "bash",
      label: `done ${i}`,
      owner: "root-jobs",
      status: "completed",
      startedAt: 100 + i,
      finishedAt: 1000 + i,
      chunks: [],
    });
  }
  const capped = await f.bridge.handle("session.jobs.list", { sessionId: "root-jobs" });
  assert.equal(capped.jobs.length, 22); // 2 active + 20 newest settled
  const olderSettledOutput = await f.bridge.handle("session.jobs.output", {
    sessionId: "root-jobs",
    jobId: "bash-shared",
    fromByte: 0,
  });
  assert.equal(olderSettledOutput.job?.id, "bash-shared");
  assert.equal(olderSettledOutput.chunks[0]?.text, "indexed\n");
  const olderSettledKill = await f.bridge.handle("session.jobs.kill", {
    sessionId: "root-jobs",
    jobId: "bash-shared",
  });
  assert.deepEqual(olderSettledKill, { outcome: "already-finished" });

  // Non-consuming output read validates fromByte, rejects foreign jobs without calling readAt, and reads visible jobs.
  await assert.rejects(
    () => f.bridge.handle("session.jobs.output", { sessionId: "root-jobs", jobId: "bash-root", fromByte: -1 }),
    /fromByte/,
  );
  const readsBeforeForeign = readAtCalls.length;
  const foreignOutput = await f.bridge.handle("session.jobs.output", {
    sessionId: "root-jobs",
    jobId: "bash-foreign",
    fromByte: 0,
  });
  assert.equal(foreignOutput.job, null);
  assert.equal(readAtCalls.length, readsBeforeForeign);

  const output = await f.bridge.handle("session.jobs.output", {
    sessionId: "root-jobs",
    jobId: "bash-root",
    fromByte: 0,
  });
  assert.equal(output.chunks.length, 1);
  assert.equal(output.chunks[0]?.text, "ready\n");
  assert.equal(output.nextByte, 6);
  assert.deepEqual(readAtCalls.at(-1), { id: "bash-root", from: 0, caller: "root-jobs" });

  // Oversized output chunks are bounded to 32 KiB on UTF-8 boundaries before JSON-RPC serialization.
  const oversizedText = "中".repeat(20_000); // 60,000 UTF-8 bytes
  const expectedOversizedTotal = Buffer.byteLength("old-prefix\n" + oversizedText, "utf8");
  records.get("bash-root")!.chunks = [
    { at: 1_000, channel: "stdout", text: "old-prefix\n" },
    { at: 1_100, channel: "stdout", text: oversizedText },
  ];
  const boundedOutput = await f.bridge.handle("session.jobs.output", {
    sessionId: "root-jobs",
    jobId: "bash-root",
    fromByte: 0,
  });
  const totalSerializedBytes = boundedOutput.chunks.reduce(
    (sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"),
    0,
  );
  assert.ok(totalSerializedBytes <= 32 * 1024, `expected <= 32 KiB, got ${totalSerializedBytes}`);
  assert.equal(boundedOutput.lossy, true);
  assert.equal(boundedOutput.chunks[0]?.gapBefore, true);
  assert.equal(boundedOutput.chunks.some((chunk) => chunk.text.includes("\uFFFD")), false);
  assert.equal(boundedOutput.nextByte, expectedOversizedTotal);

  // An in-flight session.jobs.list must not suppress a subsequent 100 ms session.jobs notification.
  const notificationsBeforeListRace = f.notifications.filter((n) => n.method === "session.jobs").length;
  records.get("bash-root")!.status = "completed";
  records.get("bash-root")!.finishedAt = 2_500;
  emitJobEvent({ type: "settled", job: toView(records.get("bash-root")!) });
  await f.bridge.handle("session.jobs.list", { sessionId: "root-jobs" });
  t.mock.timers.tick(100);
  const notificationsAfterListRace = f.notifications.filter((n) => n.method === "session.jobs");
  assert.equal(
    notificationsAfterListRace.length,
    notificationsBeforeListRace + 1,
    "listSessionJobs must not mark the new payload as already notified",
  );
  // Restore bash-root to running for the kill/close assertions below.
  records.get("bash-root")!.status = "running";
  records.get("bash-root")!.finishedAt = undefined;
  emitJobEvent({ type: "progress", job: toView(records.get("bash-root")!) });
  t.mock.timers.tick(100);

  // Foreign jobs cannot be killed; visible subagent jobs forward "cancelled by the user" and flush immediately.
  const foreignKill = await f.bridge.handle("session.jobs.kill", {
    sessionId: "root-jobs",
    jobId: "bash-foreign",
  });
  assert.deepEqual(foreignKill, { outcome: "not-found" });

  const childKill = await f.bridge.handle("session.jobs.kill", {
    sessionId: "root-jobs",
    jobId: "bash-child",
  });
  assert.deepEqual(childKill, { outcome: "requested" });
  assert.deepEqual(killedCalls.at(-1), {
    id: "bash-child",
    caller: "child-jobs",
    reason: "cancelled by the user",
  });
  const afterKill = f.notifications.filter((n) => n.method === "session.jobs").at(-1)!;
  const killedRow = (afterKill.params as { jobs: Array<{ id: string; status: string }> }).jobs.find(
    (item) => item.id === "bash-child",
  );
  assert.equal(killedRow?.status, "stopping");

  // Pending flush timers are cancelled on session.close without emitting late session.jobs.
  const countBeforeClose = f.notifications.filter((n) => n.method === "session.jobs").length;
  emitJobEvent({ type: "progress", job: toView(records.get("bash-root")!) });
  await f.bridge.handle("session.close", { sessionId: "root-jobs" });
  t.mock.timers.tick(200);
  assert.equal(f.notifications.filter((n) => n.method === "session.jobs").length, countBeforeClose);
  await f.bridge.shutdown();

  // Missing jobs service degrades cleanly to supported: false.
  const noJobs = fixture({ jobs: undefined });
  await noJobs.bridge.handle("session.open", { cwd: "/tmp", sessionId: "root-no-jobs" });
  assert.deepEqual(
    await noJobs.bridge.handle("session.jobs.list", { sessionId: "root-no-jobs" }),
    { supported: false, jobs: [] },
  );
  await noJobs.bridge.shutdown();
});
