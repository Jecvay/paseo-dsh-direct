import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  createBackgroundJobsPillController,
  formatJobElapsed,
  formatJobsHeaderSummary,
  formatJobsPillLabel,
  formatJobStatusLabel,
  shouldShowJobsPill,
  type PillButtonRegistration,
} from "../client/background-jobs-model.js";

const root = path.resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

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

test("BackgroundJobsPillController updates only display fields and holds pill visible while popover stays open", async () => {
  const created: Array<{
    id: string;
    workspaceId: string;
    agentId: string;
    title: string;
    label: string;
    visible: boolean;
    updates: Array<{ title?: string; label?: string; visible?: boolean }>;
    removed: number;
  }> = [];

  let resolveLateWorkspace!: (value: string | undefined) => void;
  const lateWorkspacePromise = new Promise<string | undefined>((resolve) => {
    resolveLateWorkspace = resolve;
  });

  const controller = createBackgroundJobsPillController({
    addPill(input) {
      const record = { ...input, updates: [] as Array<{ title?: string; label?: string; visible?: boolean }>, removed: 0 };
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
  });

  // Zero active jobs should not register a pill yet.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 0, totalCount: 0 },
  ]);
  assert.equal(created.length, 0);

  // One active job registers the pill once.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 1, totalCount: 1 },
  ]);
  assert.equal(created.length, 1);
  assert.equal(created[0]?.id, "dsh-jobs");
  assert.match(created[0]!.id, /^[a-z][a-z0-9-]*$/);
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
    title: "Jobs",
    label: "Jobs",
    visible: true,
  });

  // Closing the popover hides the pill immediately when activeCount is 0.
  controller.onPopoverClose("agent-1");
  assert.deepEqual(created[0]?.updates.at(-1), {
    title: "Jobs",
    label: "Jobs",
    visible: false,
  });

  // Workspace reassignment removes the old pill and registers a fresh one on the new workspace.
  controller.applySummaries([
    { agentId: "agent-1", workspaceId: "ws-moved", runtimeId: "rt-1", activeCount: 1, totalCount: 1 },
  ]);
  assert.equal(created[0]?.removed, 1);
  assert.equal(created.length, 2);
  assert.equal(created[1]?.workspaceId, "ws-moved");

  // Removing a retired agent from summaries removes its pill registration once no popover is open.
  controller.applySummaries([]);
  assert.equal(created[1]?.removed, 1);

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

test("client entry degrades gracefully without client.subscribe on Paseo 0.11-0.15 and subscribes on 0.16+", async () => {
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
  const code = bundled.outputFiles[0].text;
  const realPlugin = require("@getpaseo/plugin") as Record<string, unknown>;
  const noop = () => undefined;

  for (const supportsSubscriptions of [false, true]) {
    const customRequire = (specifier: string) => {
      if (specifier === "@getpaseo/plugin") {
        return supportsSubscriptions
          ? realPlugin
          : { defineRpc: realPlugin.defineRpc, defineSettings: realPlugin.defineSettings };
      }
      if (specifier === "@getpaseo/plugin/client" || specifier === "@getpaseo/plugin/client/ui" || specifier === "@getpaseo/plugin/client/react-native") {
        return {
          useRpc: noop,
          useSubscription: noop,
          useSettings: noop,
          ScrollView: noop,
          Modal: {},
          SettingsAction: noop,
          SettingsInput: noop,
          SettingsRow: noop,
          SettingsSwitch: noop,
        };
      }
      if (specifier === "react-native") {
        return { Pressable: noop, ScrollView: noop, Text: noop, View: noop };
      }
      if (specifier === "react" || specifier === "react/jsx-runtime") {
        return { useEffect: noop, useRef: noop, useState: noop, jsx: noop, jsxs: noop, Fragment: Symbol("Fragment") };
      }
      if (specifier === "@tanstack/react-query") {
        return { useMutation: noop, useQuery: noop, useQueryClient: noop };
      }
      return require(specifier);
    };

    const mod = { exports: {} as { default: (client: unknown) => () => Promise<void> } };
    const evaluate = new Function("require", "module", "exports", code);
    evaluate(customRequire, mod, mod.exports);

    let subscribed = 0;
    let released = 0;
    let onSummaryEvent: ((event: unknown) => void) | undefined;
    let onSummaryClosed: ((closed: { error?: Error }) => void) | undefined;
    const pillsAdded: Array<{
      contribution: { id: string; button: { icon: string; behavior: { kind: string } } };
      updates: Array<Record<string, unknown>>;
      removed: number;
    }> = [];
    const clientFacade: Record<string, unknown> = {
      addSettingsScreen: () => noop,
      addTimelineRenderer: () => noop,
      addComposerPill: (contribution: { id: string; button: { icon: string; behavior: { kind: string } } }) => {
        assert.match(contribution.id, /^[a-z][a-z0-9-]*$/, "Paseo requireButtonId requires lowercase slug");
        const entry = { contribution, updates: [] as Array<Record<string, unknown>>, removed: 0 };
        pillsAdded.push(entry);
        return {
          update: (patch: Record<string, unknown>) => entry.updates.push(patch),
          remove: () => { entry.removed += 1; },
        };
      },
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

    if (supportsSubscriptions) {
      // Allow rejected ready promise to settle without unhandled rejection.
      await Promise.resolve();
      onSummaryEvent?.({
        summaries: [{ agentId: "a-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 1, totalCount: 1 }],
      });
      assert.equal(pillsAdded.length, 1);
      assert.equal(pillsAdded[0]?.contribution.button.icon, "Terminal");
      assert.equal(pillsAdded[0]?.contribution.button.behavior.kind, "popover");

      // Subsequent updates must only patch display fields, never behavior or icon.
      onSummaryEvent?.({
        summaries: [{ agentId: "a-1", workspaceId: "ws-1", runtimeId: "rt-1", activeCount: 2, totalCount: 2 }],
      });
      const patch = pillsAdded[0]?.updates.at(-1);
      assert.deepEqual(patch, { title: "Jobs", label: "2 jobs", visible: true });
      assert.equal("behavior" in patch!, false);
      assert.equal("icon" in patch!, false);

      // Permanent close clears orphaned pills by removing their registrations when closed.
      onSummaryClosed?.({ error: new Error("plugin stopped") });
      assert.equal(pillsAdded[0]?.removed, 1);
    }

    await cleanup();
    assert.equal(released, supportsSubscriptions ? 1 : 0);
    if (supportsSubscriptions) {
      assert.equal(pillsAdded[0]?.removed, 1);
    }
  }
});
