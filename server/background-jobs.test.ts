import assert from "node:assert/strict";
import test from "node:test";
import type { BridgeJobOutputSlice, BridgeJobSummary } from "../shared/bridge-protocol.js";
import type {
  AgentJobOutputEvent,
  AgentJobsRosterEvent,
  AgentJobsSummariesEvent,
} from "../shared/background-jobs.js";
import type { DshBridge } from "./bridge-client.js";
import { applyOutputSlice, createBackgroundJobsHub } from "./background-jobs.js";
import { createDshProvider } from "./provider.js";

function makeJob(overrides: Partial<BridgeJobSummary> = {}): BridgeJobSummary {
  return {
    id: overrides.id ?? "bash-1",
    kind: overrides.kind ?? "bash",
    label: overrides.label ?? "sleep 30",
    status: overrides.status ?? "running",
    ownerKind: overrides.ownerKind ?? "root",
    ownerSessionId: overrides.ownerSessionId ?? "native-1",
    ...(overrides.ownerLabel !== undefined ? { ownerLabel: overrides.ownerLabel } : {}),
    ...(overrides.progress !== undefined ? { progress: overrides.progress } : {}),
    ...(overrides.detail !== undefined ? { detail: overrides.detail } : {}),
    startedAt: overrides.startedAt ?? 1_000,
    ...(overrides.finishedAt !== undefined ? { finishedAt: overrides.finishedAt } : {}),
    outputTotalBytes: overrides.outputTotalBytes ?? 0,
    outputEarliestBytes: overrides.outputEarliestBytes ?? 0,
    canReadOutput: overrides.canReadOutput ?? true,
    canStop: overrides.canStop ?? true,
  };
}

function makeFakeBridge(handlers: {
  list?: () => Promise<{ supported: boolean; jobs: BridgeJobSummary[] }>;
  output?: (params: { sessionId: string; jobId: string; fromByte?: number }) => Promise<BridgeJobOutputSlice>;
  kill?: (params: { sessionId: string; jobId: string }) => Promise<{ outcome: "requested" | "already-finished" | "not-found" }>;
  prompt?: () => Promise<{ messageId: string }>;
} = {}) {
  const listeners = new Map<string, Set<(params: any) => void>>();
  const failureListeners = new Set<(error: Error) => void>();
  const requests: Array<{ method: string; params: unknown }> = [];
  const bridge: DshBridge = {
    executable: "dsh",
    initialized: {
      protocolVersion: 1,
      profile: "paseo",
      capabilities: { stream: true, approvals: true, questions: true, history: true, cancel: true },
      catalog: {
        models: [{ id: "fixture/test", provider: "fixture", model: "test", name: "Test", providerName: "Fixture" }],
        presets: [{ id: "standard" }],
        defaultModel: { provider: "fixture", model: "test" },
        defaultPreset: "standard",
      },
    },
    async request(method: any, params: any) {
      requests.push({ method, params });
      if (method === "session.open") {
        return {
          sessionId: params.sessionId ?? "native-1",
          cwd: params.cwd,
          model: { provider: "fixture", model: "test" },
          preset: "standard",
          events: [],
        } as never;
      }
      if (method === "session.commands") return { commands: [] } as never;
      if (method === "session.close") return {} as never;
      if (method === "session.prompt" && handlers.prompt) return (await handlers.prompt()) as never;
      if (method === "session.jobs.list") {
        return (handlers.list ? await handlers.list() : { supported: true, jobs: [] }) as never;
      }
      if (method === "session.jobs.output") {
        return (handlers.output
          ? await handlers.output(params)
          : { job: null, chunks: [], nextByte: params.fromByte ?? 0, lossy: false }) as never;
      }
      if (method === "session.jobs.kill") {
        return (handlers.kill ? await handlers.kill(params) : { outcome: "requested" }) as never;
      }
      return {} as never;
    },
    on(method, listener) {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(listener as (params: any) => void);
      return () => set?.delete(listener as (params: any) => void);
    },
    onFailure(listener) {
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },
    async close() {},
  };
  return {
    bridge,
    requests,
    emit(method: string, params: unknown) {
      for (const listener of listeners.get(method) ?? []) listener(params);
    },
    fail(error: Error) {
      for (const listener of failureListeners) listener(error);
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

test("BackgroundJobsHub tracks summaries, roster updates, stale runtimeId fences, and compare-and-delete on reopen", async () => {
  const hub = createBackgroundJobsHub({ outputPollMs: 10 });
  const firstBridge = makeFakeBridge({
    list: async () => ({ supported: true, jobs: [makeJob({ id: "bash-1", label: "first job" })] }),
  });
  const secondBridge = makeFakeBridge({
    list: async () => ({ supported: true, jobs: [makeJob({ id: "bash-1", label: "second job" })] }),
  });

  const summaries: AgentJobsSummariesEvent[] = [];
  const summaryAbort = new AbortController();
  const ret1 = hub.subscribeSummaries({
    push: async (event) => { summaries.push(event); },
    signal: summaryAbort.signal,
  });
  assert.equal(ret1, undefined, "subscription handler must return void so Paseo keeps it open");

  const roster: AgentJobsRosterEvent[] = [];
  const rosterAbort = new AbortController();
  const ret2 = hub.subscribeAgentJobs(
    { agentId: "agent-1" },
    {
      push: async (event) => { roster.push(event); },
      signal: rosterAbort.signal,
    },
  );
  assert.equal(ret2, undefined);

  await flushMicrotasks();
  assert.deepEqual(summaries.at(-1), { summaries: [] });
  assert.deepEqual(roster.at(-1), { state: "inactive" });

  hub.onSessionOpened({
    runtimeId: "runtime-1",
    agentId: "agent-1",
    workspaceId: "ws-1",
    nativeSessionId: "native-1",
    bridge: firstBridge.bridge,
  });
  await flushMicrotasks();
  assert.deepEqual(summaries.at(-1), {
    summaries: [{ agentId: "agent-1", workspaceId: "ws-1", runtimeId: "runtime-1", activeCount: 1, totalCount: 1 }],
  });
  assert.equal(roster.at(-1)?.state, "ready");

  // Reopen the same agentId with a new runtimeId before closing the old runtime.
  hub.onSessionOpened({
    runtimeId: "runtime-2",
    agentId: "agent-1",
    workspaceId: "ws-1",
    nativeSessionId: "native-1",
    bridge: secondBridge.bridge,
  });
  await flushMicrotasks();

  // Closing runtime-1 must NOT evict runtime-2.
  hub.onSessionClosed("runtime-1");
  await flushMicrotasks();
  assert.deepEqual(summaries.at(-1), {
    summaries: [{ agentId: "agent-1", workspaceId: "ws-1", runtimeId: "runtime-2", activeCount: 1, totalCount: 1 }],
  });

  // A stale Stop carrying runtime-1 cannot hit runtime-2 even when jobId collides ("bash-1").
  const staleStop = await hub.stopJob({ agentId: "agent-1", runtimeId: "runtime-1", jobId: "bash-1" });
  assert.deepEqual(staleStop, { outcome: "stale-session" });
  assert.equal(secondBridge.requests.filter((r) => r.method === "session.jobs.kill").length, 0);

  // A current Stop carrying runtime-2 forwards to secondBridge.
  const currentStop = await hub.stopJob({ agentId: "agent-1", runtimeId: "runtime-2", jobId: "bash-1" });
  assert.deepEqual(currentStop, { outcome: "requested" });
  assert.equal(secondBridge.requests.filter((r) => r.method === "session.jobs.kill").length, 1);

  summaryAbort.abort();
  rosterAbort.abort();
  hub.dispose();
});

test("BackgroundJobsHub streams bounded output snapshots on demand and stops polling on settlement", async () => {
  const hub = createBackgroundJobsHub({ outputPollMs: 15, maxOutputBytes: 40 });
  let step = 0;
  const fake = makeFakeBridge({
    list: async () => ({
      supported: true,
      jobs: [makeJob({ id: "bash-out", status: "running", outputTotalBytes: 6, outputEarliestBytes: 0 })],
    }),
    output: async ({ fromByte = 0 }) => {
      step += 1;
      if (step === 1) {
        return {
          job: makeJob({ id: "bash-out", status: "running", outputTotalBytes: 6 }),
          chunks: [{ at: fromByte, text: "hello\n", channel: "stdout" }],
          nextByte: 6,
          lossy: false,
        };
      }
      return {
        job: makeJob({ id: "bash-out", status: "completed", finishedAt: 2_000, outputTotalBytes: 11 }),
        chunks: [{ at: 6, text: "done\n", channel: "stdout" }],
        nextByte: 11,
        lossy: false,
      };
    },
  });

  hub.onSessionOpened({
    runtimeId: "rt-out",
    agentId: "agent-out",
    nativeSessionId: "native-1",
    bridge: fake.bridge,
  });
  await flushMicrotasks();

  const events: AgentJobOutputEvent[] = [];
  const abort = new AbortController();
  const ret = hub.subscribeJobOutput(
    { agentId: "agent-out", runtimeId: "rt-out", jobId: "bash-out" },
    {
      push: async (event) => { events.push(event); },
      signal: abort.signal,
    },
  );
  assert.equal(ret, undefined);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], {
    type: "snapshot",
    text: "hello\n",
    truncatedHead: false,
    totalBytes: 6,
    status: "running",
    missing: false,
  });
  assert.deepEqual(events[1], {
    type: "snapshot",
    text: "hello\ndone\n",
    truncatedHead: false,
    totalBytes: 11,
    status: "completed",
    missing: false,
  });
  const countAfterComplete = fake.requests.filter((r) => r.method === "session.jobs.output").length;
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(
    fake.requests.filter((r) => r.method === "session.jobs.output").length,
    countAfterComplete,
    "output polling must stop once the terminal job is fully drained",
  );
  abort.abort();
  hub.dispose();
});

test("applyOutputSlice inserts deduplicated truncation markers and trims on UTF-8 byte boundaries", () => {
  const withGap = applyOutputSlice(
    { text: "alpha\n", truncatedHead: false },
    {
      job: null,
      chunks: [
        { at: 100, text: "beta\n", gapBefore: true },
        { at: 105, text: "gamma\n" },
      ],
      nextByte: 111,
      lossy: true,
    },
    512,
  );
  assert.equal(withGap.truncatedHead, true);
  assert.equal(withGap.text, "alpha\n\n… [output truncated] …\nbeta\ngamma\n");

  // Multi-byte UTF-8 text (Chinese characters = 3 bytes each) must stay <= maxBytes with valid UTF-8.
  const cjk = applyOutputSlice(
    { text: "", truncatedHead: false },
    {
      job: null,
      chunks: [{ at: 0, text: "第一行输出\n第二行输出\n第三行输出\n" }],
      nextByte: 51,
      lossy: false,
    },
    20,
  );
  assert.equal(cjk.truncatedHead, true);
  assert.ok(Buffer.byteLength(cjk.text, "utf8") <= 20);
  assert.ok(!cjk.text.includes("\uFFFD"), "UTF-8 continuation bytes must not produce replacement chars");
  assert.ok(cjk.text.includes("第三行输出"));
});

test("BackgroundJobsHub guards sibling output wakers against double-detach and stops polling when canReadOutput is false", async () => {
  const hub = createBackgroundJobsHub({ outputPollMs: 5_000, maxOutputBytes: 40 });
  let readsB = 0;
  let readsNoPreview = 0;
  const fake = makeFakeBridge({
    list: async () => ({
      supported: true,
      jobs: [
        makeJob({ id: "job-a", status: "completed", finishedAt: 2_000, outputTotalBytes: 2 }),
        makeJob({ id: "job-b", status: "running", outputTotalBytes: 4 }),
        makeJob({ id: "job-ro", status: "running", canReadOutput: false, outputTotalBytes: 4 }),
      ],
    }),
    output: async ({ jobId, fromByte = 0 }) => {
      if (jobId === "job-a") {
        return {
          job: makeJob({ id: "job-a", status: "completed", finishedAt: 2_000, outputTotalBytes: 2 }),
          chunks: [{ at: 0, text: "ok" }],
          nextByte: 2,
          lossy: false,
        };
      }
      if (jobId === "job-ro") {
        readsNoPreview += 1;
        return {
          job: makeJob({ id: "job-ro", status: "running", canReadOutput: false, outputTotalBytes: 4 }),
          chunks: [],
          nextByte: fromByte,
          lossy: false,
        };
      }
      readsB += 1;
      return {
        job: makeJob({
          id: "job-b",
          status: readsB >= 2 ? "completed" : "running",
          finishedAt: readsB >= 2 ? 3_000 : undefined,
          outputTotalBytes: readsB >= 2 ? 4 : 2,
        }),
        chunks: [{ at: fromByte, text: readsB >= 2 ? "2\n" : "1\n" }],
        nextByte: readsB >= 2 ? 4 : 2,
        lossy: false,
      };
    },
  });

  hub.onSessionOpened({
    runtimeId: "rt-sib",
    agentId: "agent-sib",
    nativeSessionId: "native-1",
    bridge: fake.bridge,
  });
  await flushMicrotasks();

  // Stale runtimeId immediately yields missing without calling bridge.
  const staleEvents: AgentJobOutputEvent[] = [];
  const staleAbort = new AbortController();
  hub.subscribeJobOutput(
    { agentId: "agent-sib", runtimeId: "rt-old", jobId: "job-b" },
    { push: async (e) => { staleEvents.push(e); }, signal: staleAbort.signal },
  );
  await flushMicrotasks();
  assert.equal(staleEvents.at(-1)?.missing, true);
  staleAbort.abort();

  // job-a completes immediately (removes its waker set); then job-b subscribes; then aborting job-a must NOT evict job-b's waker.
  const abortA = new AbortController();
  hub.subscribeJobOutput(
    { agentId: "agent-sib", runtimeId: "rt-sib", jobId: "job-a" },
    { push: async () => undefined, signal: abortA.signal },
  );
  await flushMicrotasks();

  const eventsB: AgentJobOutputEvent[] = [];
  const abortB = new AbortController();
  hub.subscribeJobOutput(
    { agentId: "agent-sib", runtimeId: "rt-sib", jobId: "job-b" },
    { push: async (e) => { eventsB.push(e); }, signal: abortB.signal },
  );
  await flushMicrotasks();
  assert.equal(readsB, 1);

  abortA.abort();
  hub.onSessionJobs("rt-sib", [
    makeJob({ id: "job-b", status: "completed", finishedAt: 3_000, outputTotalBytes: 4 }),
  ]);
  await flushMicrotasks();
  assert.equal(readsB, 2, "aborting finished job-a must not evict sibling job-b's waker");
  assert.equal(eventsB.at(-1)?.text, "1\n2\n");

  // canReadOutput: false emits once and returns without polling.
  const abortRo = new AbortController();
  hub.subscribeJobOutput(
    { agentId: "agent-sib", runtimeId: "rt-sib", jobId: "job-ro" },
    { push: async () => undefined, signal: abortRo.signal },
  );
  await flushMicrotasks();
  assert.equal(readsNoPreview, 1);

  abortB.abort();
  abortRo.abort();
  hub.dispose();
});

test("provider forwards PASEO_AGENT_ID, session.jobs updates, eviction paths, and mid-turn Stop without waiting on session.lane", async () => {
  const hub = createBackgroundJobsHub({ outputPollMs: 10 });
  const discovery = makeFakeBridge();
  let releasePrompt!: () => void;
  const promptPending = new Promise<{ messageId: string }>((resolve) => {
    releasePrompt = () => resolve({ messageId: "msg-1" });
  });
  let promptStarted!: () => void;
  const onPromptStarted = new Promise<void>((resolve) => { promptStarted = resolve; });
  const sessionBridge = makeFakeBridge({
    list: async () => ({ supported: true, jobs: [makeJob({ id: "bash-live", status: "running" })] }),
    prompt: () => {
      promptStarted();
      return promptPending;
    },
  });
  const secondSessionBridge = makeFakeBridge({
    list: async () => ({ supported: true, jobs: [] }),
  });

  let createdCount = 0;
  const provider = createDshProvider({
    jobsObserver: hub,
    detectDshVersion: async () => "0.2.2-rc.5",
    createBridge: async () => {
      createdCount += 1;
      if (createdCount === 1) return discovery.bridge;
      return createdCount === 2 ? sessionBridge.bridge : secondSessionBridge.bridge;
    },
  });

  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const events: any[] = [];
  connection.onEvent((event) => {
    events.push(event);
    if (event.type === "session.ready") markReady();
  });

  const summaries: AgentJobsSummariesEvent[] = [];
  const summaryAbort = new AbortController();
  hub.subscribeSummaries({
    push: async (event) => { summaries.push(event); },
    signal: summaryAbort.signal,
  });

  await connection.send({
    type: "session.open",
    requestId: "req-open",
    sessionId: "paseo-rt-1",
    history: "skip",
    config: {
      cwd: "/tmp",
      persist: true,
      mcpServers: {},
      settings: {},
      env: {
        PASEO_AGENT_ID: "agent-abc",
        PASEO_WORKSPACE_ID: "ws-xyz",
      },
    },
  });
  await ready;
  await flushMicrotasks();

  // Verify live session.jobs notification forwarding and workspaceId propagation.
  sessionBridge.emit("session.jobs", {
    sessionId: "native-1",
    jobs: [
      makeJob({ id: "bash-live", status: "running" }),
      makeJob({ id: "bash-2", status: "running" }),
    ],
  });
  await flushMicrotasks();
  assert.deepEqual(summaries.at(-1), {
    summaries: [{ agentId: "agent-abc", workspaceId: "ws-xyz", runtimeId: "paseo-rt-1", activeCount: 2, totalCount: 2 }],
  });

  // Start a prompt that blocks session.lane on the provider.
  void connection.send({
    type: "session.prompt",
    sessionId: "paseo-rt-1",
    prompt: {
      clientMessageId: "cm-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "run slow task" }] },
    },
  });
  await onPromptStarted;

  // Stop must execute immediately while session.prompt is still awaiting in session.lane.
  const stopResult = await hub.stopJob({
    agentId: "agent-abc",
    runtimeId: "paseo-rt-1",
    jobId: "bash-live",
  });
  assert.deepEqual(stopResult, { outcome: "requested" });
  assert.equal(sessionBridge.requests.filter((r) => r.method === "session.jobs.kill").length, 1);

  releasePrompt();

  // Bridge failure evicts the session immediately.
  sessionBridge.fail(new Error("bridge died"));
  await flushMicrotasks();
  assert.deepEqual(
    await hub.stopJob({ agentId: "agent-abc", runtimeId: "paseo-rt-1", jobId: "bash-live" }),
    { outcome: "stale-session" },
  );

  // Opening a second session and closing it via session.close also evicts cleanly.
  let markSecondReady!: () => void;
  const secondReady = new Promise<void>((resolve) => { markSecondReady = resolve; });
  connection.onEvent((event) => {
    if (event.type === "session.ready" && event.sessionId === "paseo-rt-2") markSecondReady();
  });
  await connection.send({
    type: "session.open",
    requestId: "req-open-2",
    sessionId: "paseo-rt-2",
    history: "skip",
    config: {
      cwd: "/tmp",
      persist: true,
      mcpServers: {},
      settings: {},
      env: { PASEO_AGENT_ID: "agent-abc", PASEO_WORKSPACE_ID: "ws-xyz" },
    },
  });
  await secondReady;
  await connection.send({ type: "session.close", requestId: "req-close-2", sessionId: "paseo-rt-2" });
  await flushMicrotasks();
  assert.deepEqual(
    await hub.stopJob({ agentId: "agent-abc", runtimeId: "paseo-rt-2", jobId: "bash-live" }),
    { outcome: "stale-session" },
  );

  await connection.close();
  summaryAbort.abort();
  hub.dispose();
});

test("BackgroundJobsHub fences in-flight output reads when the agent reopens before the RPC resolves", async () => {
  const hub = createBackgroundJobsHub({ outputPollMs: 50 });
  let resolveOldRead!: (slice: BridgeJobOutputSlice) => void;
  const oldBridge = makeFakeBridge({
    list: async () => ({ supported: true, jobs: [makeJob({ id: "bash-race", status: "running" })] }),
    output: () =>
      new Promise<BridgeJobOutputSlice>((resolve) => {
        resolveOldRead = resolve;
      }),
  });
  const newBridge = makeFakeBridge({
    list: async () => ({ supported: true, jobs: [] }),
  });

  hub.onSessionOpened({
    runtimeId: "rt-old",
    agentId: "agent-race",
    workspaceId: "ws-1",
    nativeSessionId: "native-old",
    bridge: oldBridge.bridge,
  });
  await flushMicrotasks();

  const events: AgentJobOutputEvent[] = [];
  const abort = new AbortController();
  hub.subscribeJobOutput(
    { agentId: "agent-race", runtimeId: "rt-old", jobId: "bash-race" },
    { push: async (event) => { events.push(event); }, signal: abort.signal },
  );
  await flushMicrotasks();

  // Reopen agent on a new runtime before oldBridge's read resolves.
  hub.onSessionOpened({
    runtimeId: "rt-new",
    agentId: "agent-race",
    workspaceId: "ws-1",
    nativeSessionId: "native-new",
    bridge: newBridge.bridge,
  });
  await flushMicrotasks();

  resolveOldRead({
    job: makeJob({ id: "bash-race", status: "completed", finishedAt: 2_000, outputTotalBytes: 4 }),
    chunks: [{ at: 1_500, channel: "stdout", text: "old\n" }],
    nextByte: 4,
    lossy: false,
  });
  await flushMicrotasks();

  assert.equal(events.length, 1);
  assert.equal(events[0]?.missing, true);
  assert.equal(events[0]?.text, "");

  abort.abort();
  hub.dispose();
});
