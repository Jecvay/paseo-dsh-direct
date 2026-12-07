import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  createBackgroundJobsPillController,
  createSelectedJobStore,
  fenceStoreJobForRuntime,
  formatJobElapsed,
  formatJobsHeaderSummary,
  formatJobsPillLabel,
  formatJobStatusLabel,
  jobTabStatesEqual,
  pickSelectedJob,
  planStaleRuntimeTabState,
  readJobTabState,
  resolvePanelJobSelection,
  shouldShowJobsPill,
  type PillButtonRegistration,
  type PillHostAdapter,
  type SelectedJobStore,
} from "../client/background-jobs-model.js";
import type { BackgroundJobItem } from "../shared/background-jobs.js";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

type PillAddInput = Parameters<PillHostAdapter["addPill"]>[0];
type PillUpdatePatch = Parameters<PillButtonRegistration["update"]>[0];

interface CapturedPillContribution {
  id: string;
  button: {
    title?: string;
    icon: string;
    behavior: {
      kind: string;
      Content: (props: Record<string, unknown>) => { props?: Record<string, unknown> } | null;
    };
  };
}

interface CapturedPanelContribution {
  id: string;
  title: string;
  icon: string;
  locations?: readonly string[];
  params?: { safeParse: (input: unknown) => { success: boolean; data?: unknown } };
  Component: (props: Record<string, unknown>) => { props?: Record<string, unknown> } | null;
}

test("background jobs client formatters produce concise labels, durations, and status badges", () => {
  assert.equal(formatJobsPillLabel(0), "Jobs");
  assert.equal(formatJobsPillLabel(1), "1 job");
  assert.equal(formatJobsPillLabel(3), "3 jobs");

  assert.equal(shouldShowJobsPill(0, 0), false);
  assert.equal(shouldShowJobsPill(1, 0), true);
  assert.equal(shouldShowJobsPill(0, 1), true);

  assert.equal(formatJobStatusLabel("running"), "Running");
  assert.equal(formatJobStatusLabel("stopping"), "Stopping");
  assert.equal(formatJobStatusLabel("completed"), "Completed");
  assert.equal(formatJobStatusLabel("killed"), "Stopped");
  assert.equal(formatJobStatusLabel("failed"), "Failed");

  assert.equal(formatJobElapsed(0, 10_000), "");
  assert.equal(formatJobElapsed(1_000, 1_500), "0s");
  assert.equal(formatJobElapsed(1_000, 46_000), "45s");
  assert.equal(formatJobElapsed(1_000, 61_000), "1m");
  assert.equal(formatJobElapsed(1_000, 73_000), "1m 12s");
  assert.equal(formatJobElapsed(1_000, 3_661_000), "1h 1m");

  assert.equal(formatJobsHeaderSummary([]), "Idle");
  assert.equal(formatJobsHeaderSummary([{ status: "running" }]), "1 running");
  assert.equal(
    formatJobsHeaderSummary([{ status: "running" }, { status: "completed" }]),
    "1 running · 1 finished",
  );
  assert.equal(formatJobsHeaderSummary([{ status: "killed" }]), "1 finished");
});

test("SelectedJobStore isolates per-agent state, ignores no-ops, and handles duplicate-listener unsubscribe", () => {
  const store = createSelectedJobStore();
  let agent1Notifications = 0;
  let agent2Notifications = 0;
  const listener1 = () => {
    agent1Notifications += 1;
  };
  const unsub1 = store.subscribe("agent-1", listener1);
  const unsub2 = store.subscribe("agent-2", () => {
    agent2Notifications += 1;
  });
  const unsubBlank = store.subscribe("   ", () => {
    throw new Error("blank agent subscription must never fire");
  });
  unsubBlank();

  assert.equal(store.get("agent-1"), undefined);
  store.select(" agent-1 ", " bash-2 ");
  assert.equal(store.get("agent-1"), "bash-2");
  assert.deepEqual(store.getSelection("agent-1"), { jobId: "bash-2" });
  assert.equal(agent1Notifications, 1);
  assert.equal(agent2Notifications, 0);

  // Runtime generations are stored with the selection and fence a reused job id.
  store.select("agent-rt", "bash-2", " rt-1 ");
  assert.deepEqual(store.getSelection("agent-rt"), { jobId: "bash-2", runtimeId: "rt-1" });
  store.select("agent-rt", "bash-2", "rt-1");
  assert.equal(fenceStoreJobForRuntime(store.getSelection("agent-rt"), "rt-1"), "bash-2");
  assert.equal(fenceStoreJobForRuntime(store.getSelection("agent-rt"), "rt-2"), undefined);
  assert.equal(fenceStoreJobForRuntime({ jobId: "untagged" }, "rt-2"), undefined);
  assert.equal(fenceStoreJobForRuntime({ jobId: "untagged" }, undefined), "untagged");
  assert.equal(fenceStoreJobForRuntime(undefined, "rt-1"), undefined);

  // Re-selecting the same jobId is a no-op with no redundant notification.
  store.select("agent-1", "bash-2");
  assert.equal(agent1Notifications, 1);

  // Blank agentId or jobId is ignored without notifying.
  store.select("agent-1", "   ");
  store.select("   ", "bash-9");
  assert.equal(agent1Notifications, 1);

  // Per-agent isolation: mutating agent-2 leaves agent-1 untouched.
  store.select("agent-2", "bash-other");
  assert.equal(store.get("agent-1"), "bash-2");
  assert.equal(store.get("agent-2"), "bash-other");
  assert.equal(agent1Notifications, 1);
  assert.equal(agent2Notifications, 1);

  store.select("agent-1", "bash-3");
  assert.equal(store.get("agent-1"), "bash-3");
  assert.equal(agent1Notifications, 2);

  store.clear("agent-1");
  assert.equal(store.get("agent-1"), undefined);
  assert.equal(agent1Notifications, 3);
  store.clear("agent-1");
  store.clear("missing-agent");
  assert.equal(agent1Notifications, 3);

  // Concurrent subscriptions sharing the same function reference unsubscribe independently.
  const unsub1Concurrent = store.subscribe("agent-1", listener1);
  unsub1();
  unsub1();
  store.select("agent-1", "bash-4");
  assert.equal(agent1Notifications, 4);

  // clearAll notifies active listeners for every agent that had an entry.
  store.clearAll();
  assert.equal(store.get("agent-1"), undefined);
  assert.equal(store.get("agent-2"), undefined);
  assert.equal(agent1Notifications, 5);
  assert.equal(agent2Notifications, 2);

  unsub1Concurrent();
  unsub2();
  store.select("agent-1", "bash-5");
  assert.equal(agent1Notifications, 5, "unsubscribed listener must not fire");
});

test("resolvePanelJobSelection honors explicit new-tab params while preserving chip choice across reloads", () => {
  assert.deepEqual(readJobTabState(undefined), {});
  assert.deepEqual(readJobTabState(null), {});
  assert.deepEqual(readJobTabState("raw"), {});
  assert.deepEqual(readJobTabState(["bad"]), {});
  assert.deepEqual(readJobTabState({ jobId: "  ", appliedRevision: Number.NaN }), {});
  assert.deepEqual(readJobTabState({ jobId: "bash-1", appliedRevision: Number.POSITIVE_INFINITY }), {
    jobId: "bash-1",
  });
  assert.deepEqual(readJobTabState({ jobId: "bash-1", appliedRevision: Number.NEGATIVE_INFINITY }), {
    jobId: "bash-1",
  });
  assert.deepEqual(readJobTabState({ jobId: 123, appliedRevision: 0 }), { appliedRevision: 0 });
  assert.deepEqual(readJobTabState({ jobId: " bash-2 ", appliedRevision: "3" }), { jobId: "bash-2" });
  assert.deepEqual(readJobTabState({ jobId: " bash-2 ", appliedRevision: 3 }), {
    jobId: "bash-2",
    appliedRevision: 3,
  });
  assert.deepEqual(
    readJobTabState({ jobId: "bash-3", appliedRevision: 1, runtimeId: " rt-1 " }),
    { jobId: "bash-3", appliedRevision: 1, runtimeId: "rt-1" },
  );
  assert.deepEqual(readJobTabState({ runtimeId: "   " }), {});
  assert.equal(jobTabStatesEqual({}, {}), true);
  assert.equal(
    jobTabStatesEqual({ jobId: "a", appliedRevision: 1 }, { jobId: "a", appliedRevision: 1 }),
    true,
  );
  assert.equal(
    jobTabStatesEqual({ jobId: "a", runtimeId: "rt-1" }, { jobId: "a", runtimeId: "rt-2" }),
    false,
  );
  assert.equal(
    jobTabStatesEqual({ jobId: "a", appliedRevision: 1 }, { jobId: "a", appliedRevision: 2 }),
    false,
  );
  assert.equal(jobTabStatesEqual({ jobId: "a" }, { jobId: "b" }), false);

  // New tab explicitly opened for job A overrides stale in-memory selection B.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: "job-B",
      tabState: {},
    }),
    { jobId: "job-A", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );

  // Persisted tab state without appliedRevision is overridden by an explicit paramJobId at revision 0.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: undefined,
      tabState: { jobId: "job-B" },
    }),
    { jobId: "job-A", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );

  // After user switches to job B inside the tab and reloads the app (empty store),
  // persisted `tab.state` with `appliedRevision === revision` restores job B instead of reverting to A.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: undefined,
      tabState: { jobId: "job-B", appliedRevision: 0 },
    }),
    { jobId: "job-B", applyParam: false, rebaseRevision: false, staleRuntime: false },
  );

  // Paseo 0.20 reload resets `revision` from 1 -> 0 while preserving `tab.state = { jobId: "job-B", appliedRevision: 1 }`:
  // must preserve job B, request `rebaseRevision: true`, and then honor the next 0 -> 1 retarget!
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: undefined,
      tabState: { jobId: "job-B", appliedRevision: 1 },
    }),
    { jobId: "job-B", applyParam: false, rebaseRevision: true, staleRuntime: false },
  );
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-C",
      revision: 1,
      storeJobId: undefined,
      tabState: { jobId: "job-B", appliedRevision: 0 },
    }),
    { jobId: "job-C", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );

  // Once appliedRevision matches, live store selection wins over both tabState.jobId and paramJobId.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: "job-C",
      tabState: { jobId: "job-A", appliedRevision: 0 },
    }),
    { jobId: "job-C", applyParam: false, rebaseRevision: false, staleRuntime: false },
  );

  // Once appliedRevision matches, a bare params.jobId is an old hint, not a new retarget.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: undefined,
      tabState: { appliedRevision: 0 },
    }),
    { jobId: undefined, applyParam: false, rebaseRevision: false, staleRuntime: false },
  );
  // A legacy tab state without appliedRevision still trusts its params hint.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: undefined,
      tabState: {},
    }),
    { jobId: "job-A", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );

  // Host retargeting the same tab to job A increments `revision`, overriding job B.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 1,
      storeJobId: "job-B",
      tabState: { jobId: "job-B", appliedRevision: 0 },
    }),
    { jobId: "job-A", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );

  // Non-finite revision and blank strings never loop `applyParam` or short-circuit fallback.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: Number.NaN,
      storeJobId: "   ",
      tabState: { jobId: "job-B" },
    }),
    { jobId: "job-B", applyParam: false, rebaseRevision: false, staleRuntime: false },
  );
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "   ",
      revision: 0,
      storeJobId: "",
      tabState: { jobId: "  " },
    }),
    { jobId: undefined, applyParam: false, rebaseRevision: false, staleRuntime: false },
  );

  // Paseo 0.16–0.19 (no paramJobId): live store selection wins over older tab state,
  // and empty store falls back to persisted tab state.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: undefined,
      revision: 0,
      storeJobId: "job-C",
      tabState: { jobId: "job-B" },
    }),
    { jobId: "job-C", applyParam: false, rebaseRevision: false, staleRuntime: false },
  );
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: undefined,
      revision: 0,
      storeJobId: undefined,
      tabState: { jobId: "job-B" },
    }),
    { jobId: "job-B", applyParam: false, rebaseRevision: false, staleRuntime: false },
  );
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: undefined,
      revision: 0,
      storeJobId: undefined,
      tabState: {},
    }),
    { jobId: undefined, applyParam: false, rebaseRevision: false, staleRuntime: false },
  );

  // A persisted selection from another DSH runtime is ignored, because DSH reuses job ids.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 0,
      storeJobId: undefined,
      tabState: { jobId: "job-old", appliedRevision: 0, runtimeId: "rt-old" },
      runtimeId: "rt-new",
    }),
    { jobId: undefined, applyParam: false, rebaseRevision: false, staleRuntime: true },
  );

  // The in-memory store, written by the popover before opening, still wins during a runtime change.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: undefined,
      revision: 0,
      storeJobId: "job-new",
      tabState: { jobId: "job-old", appliedRevision: 1, runtimeId: "rt-old" },
      runtimeId: "rt-new",
    }),
    { jobId: "job-new", applyParam: false, rebaseRevision: false, staleRuntime: true },
  );

  // After the stale rewrite persists the replacement with the current revision, the tab's old
  // `params.jobId` stays consumed on the next render instead of retargeting the new runtime.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-old",
      revision: 0,
      storeJobId: undefined,
      tabState: { jobId: "job-new", appliedRevision: 0, runtimeId: "rt-new" },
      runtimeId: "rt-new",
    }),
    { jobId: "job-new", applyParam: false, rebaseRevision: false, staleRuntime: false },
  );
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-old",
      revision: 1,
      storeJobId: undefined,
      tabState: { jobId: "job-new", appliedRevision: 0, runtimeId: "rt-new" },
      runtimeId: "rt-new",
    }),
    { jobId: "job-old", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );

  // Matching runtimes keep the normal revision rules.
  assert.deepEqual(
    resolvePanelJobSelection({
      paramJobId: "job-A",
      revision: 1,
      storeJobId: undefined,
      tabState: { jobId: "job-B", appliedRevision: 0, runtimeId: "rt-1" },
      runtimeId: "rt-1",
    }),
    { jobId: "job-A", applyParam: true, rebaseRevision: false, staleRuntime: false },
  );
});

test("planStaleRuntimeTabState consumes the current revision and picks a live replacement", () => {
  const active = {
    id: "active-1",
    kind: "bash",
    label: "active-1",
    status: "running" as const,
    ownerKind: "root" as const,
    startedAt: 1_000,
    outputTotalBytes: 0,
    outputEarliestBytes: 0,
    canReadOutput: true,
    canStop: true,
  };
  assert.deepEqual(
    planStaleRuntimeTabState({ jobs: [active], preferredJobId: "old-job", revision: 3 }),
    { jobId: "active-1", appliedRevision: 3 },
  );
  assert.deepEqual(
    planStaleRuntimeTabState({ jobs: [], preferredJobId: "old-job", revision: 3 }),
    { appliedRevision: 3 },
  );
  assert.deepEqual(
    planStaleRuntimeTabState({ jobs: [], preferredJobId: undefined, revision: Number.NaN }),
    { appliedRevision: 0 },
  );
});

test("pickSelectedJob prefers explicit match, then active (running/stopping), then newest settled job", () => {
  const makeItem = (
    id: string,
    status: BackgroundJobItem["status"],
    timing: { startedAt?: number; finishedAt?: number } = {},
  ): BackgroundJobItem => ({
    id,
    kind: "bash",
    label: id,
    status,
    ownerKind: "root",
    startedAt: timing.startedAt ?? 1_000,
    ...(timing.finishedAt !== undefined ? { finishedAt: timing.finishedAt } : {}),
    outputTotalBytes: 0,
    outputEarliestBytes: 0,
    canReadOutput: true,
    canStop: status === "running",
  });

  const mixed = [makeItem("settled-1", "completed"), makeItem("active-1", "running")];
  assert.equal(pickSelectedJob(mixed, "settled-1")?.id, "settled-1");
  assert.equal(pickSelectedJob(mixed, "missing-job")?.id, "active-1");

  const withStopping = [makeItem("settled-1", "completed"), makeItem("stopping-1", "stopping")];
  assert.equal(pickSelectedJob(withStopping, undefined)?.id, "stopping-1");

  // Roster order is not guaranteed: pick by finish time, not array position.
  const settledOnly = [
    makeItem("older-settled", "completed", { startedAt: 1_000, finishedAt: 1_100 }),
    makeItem("newest-settled", "killed", { startedAt: 2_000, finishedAt: 2_100 }),
  ];
  assert.equal(pickSelectedJob(settledOnly, undefined)?.id, "newest-settled");
  assert.equal(pickSelectedJob([...settledOnly].reverse(), undefined)?.id, "newest-settled");
  const finishedBeforeStarted = [
    makeItem("slow-older", "completed", { startedAt: 500, finishedAt: 2_000 }),
    makeItem("fast-newer", "killed", { startedAt: 1_500, finishedAt: 1_600 }),
  ];
  assert.equal(pickSelectedJob(finishedBeforeStarted, undefined)?.id, "slow-older");
  assert.equal(pickSelectedJob([], "any"), undefined);
});

test("BackgroundJobsPillController updates only display fields, holds pill while popover is open, and fires eviction on exit or runtime rotation", async () => {
  const created: Array<PillAddInput & { updates: PillUpdatePatch[]; removed: number }> = [];
  const evicted: string[] = [];

  let resolveLateWorkspace!: (value: string | undefined) => void;
  const lateWorkspacePromise = new Promise<string | undefined>((resolve) => {
    resolveLateWorkspace = resolve;
  });

  const controller = createBackgroundJobsPillController({
    addPill(input) {
      const record = {
        ...input,
        updates: [] as PillUpdatePatch[],
        removed: 0,
      };
      created.push(record);
      const registration: PillButtonRegistration = {
        update(patch) {
          record.updates.push(patch);
        },
        remove() {
          record.removed += 1;
        },
      };
      return registration;
    },
    async resolveWorkspaceId(agentId) {
      if (agentId === "agent-fallback") return "ws-resolved";
      if (agentId === "agent-evicted-before-resolve") return lateWorkspacePromise;
      return undefined;
    },
    onAgentEvicted(agentId) {
      evicted.push(agentId);
    },
  });

  // Zero active jobs should not register a pill yet.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 0, totalCount: 0 },
  ]);
  assert.equal(created.length, 0);
  assert.deepEqual(evicted, []);

  // One active job registers the pill once.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 1, totalCount: 1 },
  ]);
  assert.equal(created.length, 1);
  assert.equal(created[0]?.label, "1 job");
  assert.equal(created[0]?.visible, true);

  // Unchanged activeCount/visible must not emit redundant update calls.
  const updatesBeforeNoop = created[0]!.updates.length;
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 1, totalCount: 3 },
  ]);
  assert.equal(created[0]?.updates.length, updatesBeforeNoop);

  // Opening the popover and having the last job settle must hold the pill visible until popover closes.
  controller.onPopoverOpen("agent-1");
  assert.equal(created[0]?.updates.length, updatesBeforeNoop, "opening popover while already visible needs no patch");
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 0, totalCount: 1 },
  ]);
  assert.deepEqual(created[0]?.updates.at(-1), {
    label: "Jobs",
    visible: true,
  });

  // Rotating runtimeId while the same agent stays present clears stale selection immediately.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-2", activeCount: 0, totalCount: 0 },
  ]);
  assert.deepEqual(evicted, ["agent-1"]);

  // Closing the popover hides the pill immediately when activeCount is 0.
  controller.onPopoverClose("agent-1");
  assert.deepEqual(created[0]?.updates.at(-1), {
    label: "Jobs",
    visible: false,
  });
  assert.deepEqual(evicted, ["agent-1"], "popover close alone must not emit spurious eviction");

  // Workspace reassignment removes the old pill and registers a fresh one on the new workspace.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-moved", runtimeId: "rt-2", activeCount: 1, totalCount: 1 },
  ]);
  assert.equal(created[0]?.removed, 1);
  assert.equal(created.length, 2);
  assert.equal(created[1]?.workspaceId, "ws-moved");

  // Removing a retired agent fires eviction once (even if a popover is open) and does not re-fire on close.
  controller.onPopoverOpen("agent-1");
  controller.applySummaries([]);
  assert.deepEqual(evicted, ["agent-1", "agent-1"]);
  assert.equal(created[1]?.removed, 0, "pill stays mounted while popover is open");
  controller.onPopoverClose("agent-1");
  assert.equal(created[1]?.removed, 1);
  assert.deepEqual(evicted, ["agent-1", "agent-1"], "closing after eviction must not clear selection again");

  // Missing workspaceId falls back to resolveWorkspaceId asynchronously.
  controller.applySummaries([
    { agentId: "agent-fallback", runtimeId: "rt-2", activeCount: 2, totalCount: 2 },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(created.length, 3);
  assert.equal(created[2]?.workspaceId, "ws-resolved");
  assert.equal(created[2]?.label, "2 jobs");

  // Evicting an agent while workspaceId lookup is pending ignores the late resolution.
  controller.applySummaries([
    { agentId: "agent-evicted-before-resolve", runtimeId: "rt-late", activeCount: 1, totalCount: 1 },
  ]);
  controller.applySummaries([]);
  resolveLateWorkspace("ws-late");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(created.length, 3, "late workspaceId lookup must not register a pill for an evicted agent");

  // Cycling 100 retired agents leaves zero active pill registrations behind.
  const countBeforeCycle = created.length;
  for (let i = 0; i < 100; i += 1) {
    controller.applySummaries([
      { agentId: `agent-cycle-${i}`, workspaceId: "ws-cycle", runtimeId: `rt-${i}`, activeCount: 1, totalCount: 1 },
    ]);
  }
  controller.applySummaries([]);
  const cycled = created.slice(countBeforeCycle);
  assert.equal(cycled.length, 100);
  assert.ok(cycled.every((entry) => entry.removed === 1));

  controller.dispose();
  assert.equal(created[2]?.removed, 1);
});

test("client entry adapts across Paseo 0.11-0.15, partial hosts, 0.16-0.18 Explorer, 0.19 strict beside, and 0.20+ beside with params", async () => {
  const bundled = await build({
    entryPoints: [path.join(root, "index.client.tsx")],
    bundle: true,
    write: false,
    platform: "neutral",
    format: "cjs",
    jsx: "automatic",
    external: [
      "@getpaseo/plugin",
      "@getpaseo/plugin/*",
      "@tanstack/react-query",
      "react",
      "react/jsx-runtime",
      "react-native",
      "zod",
    ],
  });
  const evaluate = new Function("require", "module", "exports", bundled.outputFiles[0].text);
  const realPlugin = require("@getpaseo/plugin") as Record<string, unknown>;
  const noop = () => undefined;

  const staticModules: Record<string, unknown> = {
    "@getpaseo/plugin/client": {
      useRpc: noop,
      useSubscription: noop,
      useSettings: noop,
    },
    "@getpaseo/plugin/client/ui": {
      ScrollView: noop,
      Modal: {},
      SettingsAction: noop,
      SettingsInput: noop,
      SettingsRow: noop,
      SettingsSwitch: noop,
    },
    "@getpaseo/plugin/client/react-native": {
      ScrollView: noop,
    },
    "react-native": { Pressable: noop, ScrollView: noop, Text: noop, View: noop },
    react: { useEffect: noop, useRef: noop, useState: noop },
    "react/jsx-runtime": {
      jsx: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
      jsxs: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
      Fragment: Symbol("Fragment"),
    },
    "@tanstack/react-query": { useMutation: noop, useQuery: noop, useQueryClient: noop },
  };

  const tiers = [
    "legacy-015",
    "partial-no-panel",
    "partial-no-open-api",
    "partial-broken-layout",
    "explorer-016",
    "layout-019",
    "layout-020",
  ] as const;

  for (const tier of tiers) {
    const supportsSubscriptions = tier !== "legacy-015";
    const hasAddAgentPanel = tier !== "legacy-015" && tier !== "partial-no-panel";
    const hasOpenPanel =
      tier === "partial-no-panel" ||
      tier === "explorer-016" ||
      tier === "layout-019" ||
      tier === "layout-020";
    const hasWorkspaceLayout =
      tier === "partial-broken-layout" || tier === "layout-019" || tier === "layout-020";
    const expectsPanelRegistered = hasAddAgentPanel && (hasOpenPanel || hasWorkspaceLayout);

    const customRequire = (specifier: string) => {
      if (specifier === "@getpaseo/plugin") {
        return supportsSubscriptions
          ? realPlugin
          : { defineRpc: realPlugin.defineRpc, defineSettings: realPlugin.defineSettings };
      }
      if (specifier in staticModules) return staticModules[specifier];
      return require(specifier);
    };

    const mod = { exports: {} as { default: (client: unknown) => () => Promise<void> } };
    evaluate(customRequire, mod, mod.exports);

    let subscribed = 0;
    let released = 0;
    let onSummaryEvent: ((event: unknown) => void) | undefined;
    let onSummaryClosed: ((closed: { error?: Error }) => void) | undefined;
    const pillsAdded: Array<{
      contribution: CapturedPillContribution;
      updates: Array<Record<string, unknown>>;
      removed: number;
    }> = [];
    const panelsAdded: Array<{ contribution: CapturedPanelContribution; removed: number }> = [];
    const openPanelCalls: Array<{ id: string; options: Record<string, unknown> }> = [];
    const layoutOpenAttempts: Array<{ workspaceId: string; target: unknown; options: unknown }> = [];
    let layoutFailureMode: "none" | "throw" | "reject" | "deferred-reject" = "none";
    let layout019RejectAsync = false;
    let throwWorkspaceLayoutGetter = false;
    let failOpenPanel = false;
    let rejectDeferredLayout: ((err: Error) => void) | undefined;

    const clientFacade: Record<string, unknown> = {
      addSettingsScreen: () => noop,
      addTimelineRenderer: () => noop,
      ...(hasAddAgentPanel
        ? {
            addAgentPanel: (contribution: CapturedPanelContribution) => {
              assert.match(contribution.id, /^[a-z][a-z0-9-]*$/, "Paseo panel id requires lowercase slug");
              const entry = { contribution, removed: 0 };
              panelsAdded.push(entry);
              return () => {
                entry.removed += 1;
              };
            },
          }
        : {}),
      ...(hasOpenPanel
        ? {
            openPanel: (id: string, options: Record<string, unknown>) => {
              if (failOpenPanel) throw new Error("workspace closed");
              openPanelCalls.push({ id, options });
            },
          }
        : {}),
      addComposerPill: (contribution: CapturedPillContribution) => {
        assert.match(contribution.id, /^[a-z][a-z0-9-]*$/, "Paseo requireButtonId requires lowercase slug");
        const entry = { contribution, updates: [] as Array<Record<string, unknown>>, removed: 0 };
        pillsAdded.push(entry);
        return {
          update: (patch: Record<string, unknown>) => entry.updates.push(patch),
          remove: () => { entry.removed += 1; },
        };
      },
      ...(hasWorkspaceLayout
        ? {
            workspaceLayout: (workspaceId: string) => {
              if (throwWorkspaceLayoutGetter) throw new Error("workspace unknown");
              if (tier === "partial-broken-layout") return {};
              return {
                open: (target: { panelId: string; params?: Record<string, unknown> }, options: unknown) => {
                  layoutOpenAttempts.push({ workspaceId, target, options });
                  if (layoutFailureMode === "deferred-reject") {
                    return new Promise<void>((_resolve, reject) => {
                      rejectDeferredLayout = reject;
                    });
                  }
                  if (layoutFailureMode === "throw") throw new Error("split unavailable");
                  if (layoutFailureMode === "reject") return Promise.reject(new Error("async split unavailable"));
                  // Paseo 0.19.0–0.19.3 validates agent panels with z.strictObject({ agentId }).
                  if (tier === "layout-019" && target.params && "jobId" in target.params) {
                    const err = new Error(`Panel "paseo-dsh-direct/${target.panelId}" does not accept these params`);
                    if (layout019RejectAsync) return Promise.reject(err);
                    throw err;
                  }
                  return undefined;
                },
              };
            },
          }
        : {}),
      ...(supportsSubscriptions
        ? {
            subscribe: (
              _contract: unknown,
              _input: unknown,
              onEvent: (event: unknown) => void,
              options?: { onClosed?: (closed: { error?: Error }) => void },
            ) => {
              subscribed += 1;
              onSummaryEvent = onEvent;
              onSummaryClosed = options?.onClosed;
              return Object.assign(() => { released += 1; }, {
                ready: Promise.reject(new Error("permission denied")),
                release: async () => { released += 1; },
              });
            },
          }
        : {}),
    };

    const cleanup = mod.exports.default(clientFacade);
    assert.equal(subscribed, supportsSubscriptions ? 1 : 0);
    assert.equal(pillsAdded.length, 0);
    assert.equal(panelsAdded.length, expectsPanelRegistered ? 1 : 0);

    if (supportsSubscriptions) {
      await Promise.resolve();
      onSummaryEvent?.({
        summaries: [{ agentId: "a-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 1, totalCount: 1 }],
      });
      assert.equal(pillsAdded.length, 1);
      assert.equal(pillsAdded[0]?.contribution.button.title, "Jobs");
      assert.equal(pillsAdded[0]?.contribution.button.icon, "Terminal");
      assert.equal(pillsAdded[0]?.contribution.button.behavior.kind, "popover");

      const popoverTree = pillsAdded[0]!.contribution.button.behavior.Content({
        context: "agent",
        workspaceId: "ws-1",
        agentId: "a-1",
        theme: {},
        layout: { compact: false, platform: "web" },
        close: noop,
      });
      const lifecycle = popoverTree?.props?.lifecycle as {
        canOpenJobPanel?: (workspaceId: string) => boolean;
        onOpenJobPanel?: (
          target: {
            workspaceId: string;
            agentId: string;
            jobId: string;
            runtimeId?: string;
          },
        ) => boolean | Promise<boolean>;
      };

      if (!expectsPanelRegistered) {
        assert.equal(lifecycle.canOpenJobPanel, undefined);
        assert.equal(lifecycle.onOpenJobPanel, undefined);
      } else if (tier === "partial-broken-layout") {
        // Workspace layout object lacks `.open` and `openPanel` is absent: UI hides Panel and ignores opens.
        assert.equal(lifecycle.canOpenJobPanel?.("ws-1"), false);
        const brokenPanelTree = panelsAdded[0]!.contribution.Component({
          agentId: "a-1",
          params: { agentId: "a-1" },
          revision: 0,
          theme: {},
          layout: { compact: false, platform: "web" },
        });
        const brokenSelectedJobs = brokenPanelTree?.props?.selectedJobs as SelectedJobStore;
        await lifecycle.onOpenJobPanel?.({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-ignored" });
        assert.equal(brokenSelectedJobs.get("a-1"), undefined);
      } else {
        assert.equal(lifecycle.canOpenJobPanel?.("ws-1"), true);
        assert.equal(lifecycle.canOpenJobPanel?.("   "), false);
        assert.equal(panelsAdded[0]?.contribution.id, "dsh-job");
        assert.equal(panelsAdded[0]?.contribution.title, "Jobs");
        assert.equal(panelsAdded[0]?.contribution.icon, "Terminal");
        assert.deepEqual(panelsAdded[0]?.contribution.locations, ["workspace", "explorer"]);

        const emptyParsed = panelsAdded[0]?.contribution.params?.safeParse({});
        assert.equal(emptyParsed?.success, true);
        assert.deepEqual(emptyParsed?.data, {});

        const jobParsed = panelsAdded[0]?.contribution.params?.safeParse({ jobId: "bash-1" });
        assert.equal(jobParsed?.success, true);
        assert.deepEqual(jobParsed?.data, { jobId: "bash-1" });

        assert.equal(panelsAdded[0]?.contribution.params?.safeParse({ jobId: 123 }).success, false);

        // BackgroundJobPanel normalizes missing agentId, trimmed/blank jobId, non-finite revision, and tab.
        assert.equal(
          panelsAdded[0]!.contribution.Component({
            agentId: "",
            params: { agentId: "" },
            revision: 0,
            theme: {},
            layout: { compact: false, platform: "web" },
          }),
          null,
        );
        const mockTab = { state: { jobId: "bash-saved", appliedRevision: 0 }, setState: noop };
        const panelTree = panelsAdded[0]!.contribution.Component({
          agentId: "a-1",
          params: { agentId: "a-1", jobId: "  bash-param  " },
          revision: Number.NaN,
          tab: mockTab,
          theme: {},
          layout: { compact: false, platform: "web" },
        });
        assert.equal(panelTree?.props?.paramJobId, "bash-param");
        assert.equal(panelTree?.props?.revision, 0);
        assert.equal(panelTree?.props?.tab, mockTab);
        const blankParamTree = panelsAdded[0]!.contribution.Component({
          agentId: "a-1",
          params: { agentId: "a-1", jobId: "   " },
          theme: {},
          layout: { compact: false, platform: "web" },
        });
        assert.equal(blankParamTree?.props?.paramJobId, undefined);
        assert.equal(blankParamTree?.props?.revision, 0);

        const selectedJobs = panelTree?.props?.selectedJobs as SelectedJobStore;
        assert.equal(typeof selectedJobs?.get, "function");

        // Blank targets are ignored cleanly without mutating selectedJobs or calling host APIs.
        assert.equal(
          await lifecycle.onOpenJobPanel!({ workspaceId: "   ", agentId: "a-1", jobId: "bash-0" }),
          false,
        );
        assert.equal(
          await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: " ", jobId: "bash-0" }),
          false,
        );
        assert.equal(
          await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "  " }),
          false,
        );
        assert.equal(selectedJobs.get("a-1"), undefined);
        assert.equal(layoutOpenAttempts.length, 0);
        assert.equal(openPanelCalls.length, 0);

        // Padded valid targets are trimmed before storing and forwarding.
        assert.equal(
          await lifecycle.onOpenJobPanel!({ workspaceId: " ws-1 ", agentId: " a-1 ", jobId: " bash-1 " }),
          true,
        );
        assert.equal(selectedJobs.get("a-1"), "bash-1");

        if (tier === "layout-020") {
          assert.deepEqual(layoutOpenAttempts, [
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1", jobId: "bash-1" } },
              options: { placement: { type: "beside" } },
            },
          ]);
          assert.equal(openPanelCalls.length, 0);

          // Sync throw tries `{ agentId, jobId }`, retries `{ agentId }`, then falls back to Explorer.
          layoutFailureMode = "throw";
          const beforeSyncThrow = layoutOpenAttempts.length;
          assert.equal(
            await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-2" }),
            true,
          );
          assert.equal(selectedJobs.get("a-1"), "bash-2");
          assert.deepEqual(layoutOpenAttempts.slice(beforeSyncThrow), [
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1", jobId: "bash-2" } },
              options: { placement: { type: "beside" } },
            },
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1" } },
              options: { placement: { type: "beside" } },
            },
          ]);
          assert.deepEqual(openPanelCalls, [
            { id: "dsh-job", options: { workspaceId: "ws-1", agentId: "a-1", location: "explorer" } },
          ]);

          // Async rejection also attempts both `beside` forms before Explorer without unhandled rejection.
          layoutFailureMode = "reject";
          const beforeAsyncReject = layoutOpenAttempts.length;
          assert.equal(
            await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-3" }),
            true,
          );
          assert.equal(selectedJobs.get("a-1"), "bash-3");
          assert.equal(layoutOpenAttempts.length - beforeAsyncReject, 2);
          assert.equal(openPanelCalls.length, 2);

          // Throwing workspaceLayout(ws) getter degrades smoothly to openPanel Explorer.
          throwWorkspaceLayoutGetter = true;
          assert.equal(lifecycle.canOpenJobPanel?.("ws-1"), true);
          assert.equal(
            await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-3b" }),
            true,
          );
          assert.equal(openPanelCalls.length, 3);
          throwWorkspaceLayoutGetter = false;
        } else if (tier === "layout-019") {
          // Paseo 0.19 rejects `{ agentId, jobId }` synchronously -> retries `{ agentId }` with `beside`.
          assert.deepEqual(layoutOpenAttempts, [
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1", jobId: "bash-1" } },
              options: { placement: { type: "beside" } },
            },
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1" } },
              options: { placement: { type: "beside" } },
            },
          ]);
          assert.equal(openPanelCalls.length, 0);

          // Async rejection of `{ agentId, jobId }` also retries `{ agentId }` with `beside`.
          layout019RejectAsync = true;
          const beforeAsync019 = layoutOpenAttempts.length;
          assert.equal(
            await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-1b" }),
            true,
          );
          assert.equal(selectedJobs.get("a-1"), "bash-1b");
          assert.deepEqual(layoutOpenAttempts.slice(beforeAsync019), [
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1", jobId: "bash-1b" } },
              options: { placement: { type: "beside" } },
            },
            {
              workspaceId: "ws-1",
              target: { panelId: "dsh-job", params: { agentId: "a-1" } },
              options: { placement: { type: "beside" } },
            },
          ]);
          assert.equal(openPanelCalls.length, 0);

          // If the `{ agentId }` retry also rejects, falls back to Explorer cleanly.
          layoutFailureMode = "reject";
          assert.equal(
            await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-1c" }),
            true,
          );
          assert.equal(openPanelCalls.length, 1);
          layoutFailureMode = "none";
          layout019RejectAsync = false;
        } else {
          assert.deepEqual(openPanelCalls, [
            { id: "dsh-job", options: { workspaceId: "ws-1", agentId: "a-1", location: "explorer" } },
          ]);
        }

        // Every open path failing reports failure and leaves the previous selection untouched.
        failOpenPanel = true;
        layoutFailureMode = "throw";
        const selectedBeforeFailedOpen = selectedJobs.get("a-1");
        assert.equal(
          await lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-4" }),
          false,
        );
        assert.equal(selectedJobs.get("a-1"), selectedBeforeFailedOpen);
        failOpenPanel = false;

        // A click from a popover built on an older runtime must not target a reused job id.
        const attemptsBeforeStaleRuntime = layoutOpenAttempts.length;
        const openCallsBeforeStaleRuntime = openPanelCalls.length;
        assert.equal(
          await lifecycle.onOpenJobPanel!({
            workspaceId: "ws-1",
            agentId: "a-1",
            jobId: "bash-from-old-runtime",
            runtimeId: "rt-0",
          }),
          false,
        );
        assert.equal(layoutOpenAttempts.length, attemptsBeforeStaleRuntime);
        assert.equal(openPanelCalls.length, openCallsBeforeStaleRuntime);
        assert.equal(selectedJobs.get("a-1"), selectedBeforeFailedOpen);

        // The current runtime keeps opening normally.
        assert.equal(
          await lifecycle.onOpenJobPanel!({
            workspaceId: "ws-1",
            agentId: "a-1",
            jobId: "bash-current",
            runtimeId: "rt-1",
          }),
          true,
        );
        assert.equal(selectedJobs.get("a-1"), "bash-current");

        // Runtime rotation clears stale selectedJobs entry for the agent.
        onSummaryEvent?.({
          summaries: [{ agentId: "a-1", workspaceId: "ws-1", runtimeId: "rt-2", activeCount: 1, totalCount: 1 }],
        });
        assert.equal(selectedJobs.get("a-1"), undefined);

        // Start a deferred layout open on layout-020 to verify settling after cleanup() fires no retry/openPanel.
        if (tier === "layout-020") {
          layoutFailureMode = "deferred-reject";
          void lifecycle.onOpenJobPanel!({ workspaceId: "ws-1", agentId: "a-1", jobId: "bash-late" });
        }
      }

      // Subsequent updates must only patch display fields, never behavior or icon.
      onSummaryEvent?.({
        summaries: [{ agentId: "a-1", workspaceId: "ws-1", runtimeId: "rt-2", activeCount: 2, totalCount: 2 }],
      });
      const patch = pillsAdded[0]?.updates.at(-1);
      assert.deepEqual(patch, { label: "2 jobs", visible: true });
      assert.equal("behavior" in patch!, false);
      assert.equal("icon" in patch!, false);

      // Permanent close clears orphaned pills by removing their registrations when closed.
      onSummaryClosed?.({ error: new Error("plugin stopped") });
      assert.equal(pillsAdded[0]?.removed, 1);
    }

    const attemptsBeforeCleanup = layoutOpenAttempts.length;
    const openCallsBeforeCleanup = openPanelCalls.length;
    await cleanup();
    await cleanup();
    if (expectsPanelRegistered) {
      assert.equal(panelsAdded[0]?.removed, 1, "cleanup must remove the panel once");
    }
    if (supportsSubscriptions) {
      assert.equal(released, 1, "cleanup must release the summary subscription once");
    }
    if (rejectDeferredLayout) {
      rejectDeferredLayout(new Error("late rejection after dispose"));
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(layoutOpenAttempts.length, attemptsBeforeCleanup, "disposed cleanup must not retry beside");
      assert.equal(openPanelCalls.length, openCallsBeforeCleanup, "disposed cleanup must not call openPanel");
    }
  }
});
