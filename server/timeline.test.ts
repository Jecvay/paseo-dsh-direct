import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import {
  CARD_KINDS,
  CARD_VERSION,
  PLUGIN_ID,
  goalCardSchema,
  permissionPresetCardSchema,
  planModeCardSchema,
} from "../shared/timeline-cards.js";
import type { DshSessionEvent } from "../shared/bridge-protocol.js";
import { TimelineProjector } from "./timeline.js";

function timelineItem(event: ProviderEvent) {
  assert.equal(event.type, "timeline.item");
  return event.item;
}

describe("TimelineProjector", () => {
  it("projects compaction cards and abnormal turn ends", () => {
    const projector = new TimelineProjector("paseo-session");
    const items = [
      { type: "compaction/start", seq: 1, time: 1, data: { compactionId: "c1", sourceCommandId: "cmd-1", turn: null } },
      { type: "compaction/summary", seq: 2, time: 2, data: { compactionId: "c1", shadowedTokenCount: 4200 } },
      { type: "compaction/end", seq: 3, time: 3, data: { compactionId: "c1", turn: null } },
      { type: "compaction/start", seq: 4, time: 4, data: { compactionId: "c2", turn: 3 } },
      { type: "compaction/end", seq: 5, time: 5, data: { compactionId: "c2", turn: 3, error: "boom" } },
      { type: "turn/end", seq: 6, time: 6, data: { turn: 3, reason: { kind: "max-tokens" } } },
    ].flatMap((event) => projector.projectEvent(event).map(timelineItem));
    assert.deepEqual(items, [
      { type: "compaction", id: "compaction:c1", status: "loading", trigger: "manual" },
      { type: "compaction", id: "compaction:c1", status: "completed", trigger: "manual", preTokens: 4200 },
      { type: "compaction", id: "compaction:c2", status: "loading", trigger: "auto" },
      { type: "compaction", id: "compaction:c2", status: "completed", trigger: "auto" },
      { type: "notification", id: "compaction:c2:error", level: "error", message: "Compaction failed: boom" },
      {
        type: "notification",
        id: "turn-end:6",
        level: "warning",
        message: "The model reached its output token limit in this turn; the reply may be incomplete.",
      },
    ]);
  });

  it("replays turn failures and marks attachments in user messages", () => {
    const projector = new TimelineProjector("paseo-session");
    const [user] = projector.projectEvent({
      type: "user/message",
      seq: 1,
      time: 1,
      data: {
        id: "u1",
        source: { kind: "user" },
        content: [
          { type: "text", text: "see" },
          { type: "image", attachment: { attachmentId: "a" } },
          { type: "file", attachment: { attachmentId: "b", name: "notes.txt" } },
        ],
      },
    });
    assert.equal(user && timelineItem(user).type === "user_message" && (timelineItem(user) as { text: string }).text, "see\n[image]\n[file: notes.txt]");
    const [error] = projector.projectEvent({
      type: "turn/end",
      seq: 2,
      time: 2,
      data: { turn: 1, reason: { kind: "error", error: { message: "no adapter", code: "NO_ADAPTER" } } },
    });
    assert.deepEqual(error && timelineItem(error), { type: "error", id: "turn-error:2", message: "[NO_ADAPTER] no adapter" });
    assert.deepEqual(
      projector.projectEvent({ type: "turn/end", seq: 3, time: 3, data: { turn: 2, reason: { kind: "completed" } } }),
      [],
    );
  });

  it("tags a correlated user message with the host client id and keeps the native id", () => {
    const projector = new TimelineProjector("paseo-session");
    const event = {
      type: "user/message" as const,
      seq: 4,
      time: 4,
      data: { id: "native-u1", source: { kind: "user" }, content: [{ type: "text" as const, text: "steer" }] },
    };
    assert.deepEqual(projector.projectEvent(event, { clientMessageId: "client-1" }).map(timelineItem), [
      { type: "user_message", id: "native-u1", messageId: "native-u1", clientMessageId: "client-1", text: "steer" },
    ]);
    // Without a correlation the message stays native-only, as on history replay.
    assert.deepEqual(projector.projectEvent(event).map(timelineItem), [
      { type: "user_message", id: "native-u1", messageId: "native-u1", text: "steer" },
    ]);
  });

  it("uses one shared messageId across transient delta ids through the durable message", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "attempt-1", revision: 0, turn: 2, step: 3 });
    const first = projector.projectStream({
      type: "chunk",
      attemptId: "attempt-1",
      revision: 0,
      index: 10,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Hel" },
    });
    const second = projector.projectStream({
      type: "chunk",
      attemptId: "attempt-1",
      revision: 0,
      index: 11,
      time: 1_001,
      chunk: { type: "text-delta", index: 0, text: "lo" },
    });
    const durable = projector.projectEvent({
      type: "assistant/message",
      seq: 8,
      time: 1_002,
      data: {
        turn: 2,
        step: 3,
        message: { id: "message-1", content: [{ type: "text", text: "Hello" }] },
      },
    });

    // Each delta has its own id; Paseo joins them by adjacency, not by id.
    assert.deepEqual(
      [first[0], second[0]].map((event) => timelineItem(event!).id),
      [
        "assistant_message:turn:2:step:3:attempt:0:0#0:10",
        "assistant_message:turn:2:step:3:attempt:0:0#0:11",
      ],
    );
    assert.deepEqual(
      [first[0], second[0]].map((event) => {
        const item = timelineItem(event!);
        return item.type === "assistant_message" ? item.text : "";
      }),
      ["Hel", "lo"],
    );
    // The settled message repeats what the stream already delivered, so it adds nothing.
    assert.deepEqual(durable, []);
  });

  it("keeps retries at the same turn and step in separate timeline items", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "attempt-1", revision: 1, turn: 2, step: 3 });
    const failed = projector.projectStream({
      type: "chunk",
      attemptId: "attempt-1",
      revision: 2,
      index: 0,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Partial" },
    });
    projector.projectEvent({
      type: "assistant/attempt",
      seq: 8,
      time: 1_001,
      data: { turn: 2, step: 3, stream: [] },
    });
    projector.projectStream({
      type: "end",
      attemptId: "attempt-1",
      revision: 3,
      index: 1,
      outcome: { kind: "committed", eventType: "assistant/attempt", seq: 8 },
    });

    projector.projectStream({ type: "start", attemptId: "attempt-2", revision: 4, turn: 2, step: 3 });
    const retried = projector.projectStream({
      type: "chunk",
      attemptId: "attempt-2",
      revision: 5,
      index: 0,
      time: 1_002,
      chunk: { type: "text-delta", index: 0, text: "Complete" },
    });
    const durable = projector.projectEvent({
      type: "assistant/message",
      seq: 9,
      time: 1_003,
      data: {
        turn: 2,
        step: 3,
        message: { id: "message-2", content: [{ type: "text", text: "Complete" }] },
      },
    });

    assert.equal(timelineItem(failed[0]!).id, "assistant_message:turn:2:step:3:attempt:0:0#2:0");
    assert.equal(timelineItem(retried[0]!).id, "assistant_message:turn:2:step:3:attempt:1:0#5:0");
    const retriedItem = timelineItem(retried[0]!);
    assert.equal(retriedItem.type, "assistant_message");
    assert.equal(retriedItem.text, "Complete");
    // The retry streamed the whole message, so the settled copy is redundant.
    assert.deepEqual(durable, []);
  });

  it("reconstructs the same retry item id when replaying durable history", () => {
    const failedAttempt = {
      type: "assistant/attempt",
      seq: 7,
      time: 999,
      data: { turn: 2, step: 3, stream: [] },
    } as const;
    const finalMessage = {
      type: "assistant/message",
      seq: 8,
      time: 1_000,
      data: {
        turn: 2,
        step: 3,
        message: { id: "message-1", content: [{ type: "text", text: "Hello" }] },
      },
    } as const;

    const live = new TimelineProjector("paseo-session");
    live.projectStream({ type: "start", attemptId: "attempt-1", revision: 1, turn: 2, step: 3 });
    live.projectEvent(failedAttempt);
    live.projectStream({ type: "start", attemptId: "attempt-2", revision: 4, turn: 2, step: 3 });
    const streamed = live.projectStream({
      type: "chunk",
      attemptId: "attempt-2",
      revision: 5,
      index: 0,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Hello" },
    });
    const durable = live.projectEvent(finalMessage);

    const replay = new TimelineProjector("paseo-session");
    replay.projectEvent(failedAttempt);
    const replayed = replay.projectEvent(finalMessage);

    // The live projector streamed the text, so its settled copy adds nothing.
    assert.deepEqual(durable, []);
    // A fresh projector has no stream state, so replaying history yields the full text
    // under the same item id.
    // The streamed delta has its own id; the replayed durable item keeps the
    // block id because it is a complete message.
    assert.deepEqual(
      [streamed[0], replayed[0]].map((event) => timelineItem(event!).id),
      [
        "assistant_message:turn:2:step:3:attempt:1:0#5:0",
        "assistant_message:turn:2:step:3:attempt:1:0",
      ],
    );
    assert.equal(
      timelineItem(replayed[0]!).type === "assistant_message"
        ? (timelineItem(replayed[0]!) as { text: string }).text
        : "",
      "Hello",
    );
  });

  it("settles a running tool card from a tool result", () => {
    const projector = new TimelineProjector("paseo-session");
    const running = projector.projectEvent({
      type: "tool/call",
      seq: 3,
      time: 1_000,
      data: { callId: "call-1", name: "bash", arguments: '{"command":"pwd"}' },
    });
    // DSH 0.1.7 records the call id on the tool message with plain text blocks.
    const completed = projector.projectEvent({
      type: "tool/result",
      seq: 4,
      time: 1_001,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "tool",
          source: { kind: "tool", callId: "call-1" },
          toolCallId: "call-1",
          content: [{ type: "text", text: "/repo" }],
          isError: false,
        },
      },
    });

    assert.equal(timelineItem(running[0]!).type, "tool_call");
    const result = timelineItem(completed[0]!);
    assert.equal(result.type, "tool_call");
    assert.equal(result.status, "completed");
    assert.equal(result.detail.type, "shell");
    if (result.detail.type === "shell") assert.equal(result.detail.output, "/repo");
  });

  it("settles a tool result that only carries source.callId and marks errors", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectEvent({
      type: "tool/call",
      seq: 3,
      time: 1_000,
      data: { callId: "call-9", name: "bash", arguments: '{"command":"ls"}' },
    });
    // No `toolCallId` field: the fallback reads `source.callId`.
    const errored = projector.projectEvent({
      type: "tool/result",
      seq: 4,
      time: 1_001,
      data: {
        message: {
          role: "tool",
          source: { kind: "tool", callId: "call-9" },
          content: [{ type: "text", text: "boom" }],
          isError: true,
        },
      },
    });

    const item = timelineItem(errored[0]!);
    assert.equal(item.type, "tool_call");
    assert.equal(item.status, "failed");
    if (item.type === "tool_call") assert.equal(item.error, "boom");
  });

  it("still settles the legacy tool-result content block layout", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectEvent({
      type: "tool/call",
      seq: 3,
      time: 1_000,
      data: { callId: "call-legacy", name: "bash", arguments: "{}" },
    });
    const legacy = projector.projectEvent({
      type: "tool/result",
      seq: 4,
      time: 1_001,
      data: {
        message: {
          content: [
            { type: "tool-result", toolCallId: "call-legacy", content: [{ type: "text", text: "ok" }] },
          ],
        },
      },
    });

    const item = timelineItem(legacy[0]!);
    assert.equal(item.type, "tool_call");
    assert.equal(item.status, "completed");
  });

  it("settles still-running tool cards when a turn ends", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectEvent({
      type: "tool/call",
      seq: 3,
      time: 1_000,
      data: { callId: "call-stuck", name: "bash", arguments: '{"command":"sleep 60"}' },
    });
    const settled = projector.projectEvent({
      type: "turn/end",
      seq: 4,
      time: 1_050,
      data: { turn: 1, reason: { kind: "cancelled" } },
    });

    const card = settled.map(timelineItem).find((item) => item.type === "tool_call");
    assert.ok(card, "turn end settles the interrupted tool card");
    assert.equal(card!.type === "tool_call" ? card!.status : "", "failed");
  });

  it("does not expose plugin-injected user messages as chat bubbles", () => {
    const projector = new TimelineProjector("paseo-session");
    const injected = projector.projectEvent({
      type: "user/message",
      seq: 1,
      time: 1_000,
      data: {
        id: "plugin-context",
        role: "user",
        source: { kind: "plugin", plugin: "compact" },
        content: [{ type: "text", text: "Internal plugin context" }],
      },
    });
    const actualUser = projector.projectEvent({
      type: "user/message",
      seq: 2,
      time: 1_001,
      data: {
        id: "user-1",
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "Hello" }],
      },
    });

    assert.deepEqual(injected, []);
    assert.equal(timelineItem(actualUser[0]!).type, "user_message");
  });
});

const schemas = {
  [CARD_KINDS.planMode]: planModeCardSchema,
  [CARD_KINDS.permissionPreset]: permissionPresetCardSchema,
  [CARD_KINDS.goal]: goalCardSchema,
} as const;

function ev(seq: number, type: string, data: Record<string, unknown>): DshSessionEvent {
  return { type, seq, time: seq, data: data as DshSessionEvent["data"] };
}

function goalEvent(seq: number, operation: string, extra: Record<string, unknown> = {}): DshSessionEvent {
  const goal = { id: "g1", revision: 1, objective: "ship it", phase: "active", maxGoalRounds: 10 };
  return ev(seq, "goal/change", { kind: "goal/change", version: 1, operation, goal, ...extra });
}

function goalUser(seq: number, round: number): DshSessionEvent {
  return ev(seq, "user/message", {
    id: `m${seq}`,
    content: [{ type: "text", text: "continue" }],
    source: { kind: "goal", goalId: "g1", revision: 1, round },
  });
}

/** Projects events and returns plugin cards, validating each against its schema. */
function cards(projector: TimelineProjector, events: DshSessionEvent[]) {
  return events.flatMap((event) =>
    projector.projectEvent(event).flatMap((projected) => {
      const item = timelineItem(projected);
      if (item.type !== "plugin") return [];
      assert.equal(item.pluginId, PLUGIN_ID);
      assert.equal(item.version, CARD_VERSION);
      schemas[item.kind as keyof typeof schemas].parse(item.data);
      return [item];
    }),
  );
}

describe("TimelineProjector plan text", () => {
  const plan = "# Plan\n\n- 写入 `hello.txt`\n\n```text\nhi\n```\n";
  const call = ev(1, "tool/call", { callId: "plan-call", name: "exit_plan_mode", arguments: JSON.stringify({ plan }) });
  const result = ev(2, "tool/result", { toolCallId: "plan-call", content: [{ type: "text", text: "Approved" }] });
  function toolItem(event: ProviderEvent | undefined) {
    assert.ok(event?.type === "timeline.item" && event.item.type === "tool_call");
    return event.item;
  }

  it("keeps complete Markdown through the live call, result, and fresh history replay", () => {
    for (const projector of [new TimelineProjector("live"), new TimelineProjector("replay")]) {
      assert.deepEqual(toolItem(projector.projectEvent(call)[0]).detail, { type: "plan", text: plan });
      const completed = toolItem(projector.projectEvent(result)[0]);
      assert.equal(completed.status, "completed");
      assert.deepEqual(completed.detail, { type: "plan", text: plan });
    }
  });

  it("does not show raw JSON while streamed plan arguments are incomplete", () => {
    const projector = new TimelineProjector("stream");
    const frame = (index: number, argumentsDelta: string) => ({
      type: "chunk" as const, attemptId: "plan-attempt", revision: 0, index, time: 1,
      chunk: { type: "tool-call-delta", index: 0, id: "plan-call", name: "exit_plan_mode", argumentsDelta },
    });
    const json = JSON.stringify({ plan });
    const split = Math.floor(json.length / 2);
    assert.deepEqual(toolItem(projector.projectStream(frame(0, json.slice(0, split)))[0]).detail, { type: "plan", text: "" });
    projector.projectStream(frame(1, json.slice(split)), { deferToolDetail: true });
    assert.deepEqual(toolItem(projector.materializeToolCall("plan-call")).detail, { type: "plan", text: plan });
    assert.deepEqual(toolItem(projector.projectEvent(call)[0]).detail, { type: "plan", text: plan });
  });

  it("handles settled assistant tool blocks and matches only the built-in tool", () => {
    const projector = new TimelineProjector("settled");
    const [settled] = projector.projectEvent(ev(1, "assistant/message", {
      turn: 1, step: 0, message: { id: "plan-message", content: [{ type: "tool-call", id: "plan-call", name: "exit_plan_mode", arguments: { plan } }] },
    }));
    assert.deepEqual(toolItem(settled).detail, { type: "plan", text: plan });
    for (const name of ["mcp__example__exit_plan_mode", "exit_plan_mode_extra"]) {
      const [other] = projector.projectEvent(ev(2, "tool/call", { callId: name, name, arguments: { plan } }));
      assert.equal(toolItem(other).detail.type, "unknown");
    }
    const [invalid] = projector.projectEvent(ev(3, "tool/call", { callId: "invalid", name: "exit_plan_mode", arguments: { plan: 42 } }));
    assert.deepEqual(toolItem(invalid).detail, { type: "plan", text: "" });
  });
});

describe("TimelineProjector plugin cards", () => {
  it("emits plan-mode cards only when the value changes", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [
      ev(1, "plan/mode", { active: false }),
      ev(2, "plan/mode", { active: true }),
      ev(3, "plan/mode", { active: true }),
      ev(4, "plan/mode", { active: false }),
    ]);
    assert.deepEqual(items.map((item) => [item.id, item.kind, item.data]), [
      ["plan-mode:2", "plan-mode", { active: true }],
      ["plan-mode:4", "plan-mode", { active: false }],
    ]);
  });

  it("uses the first permission preset only as the baseline", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [
      ev(1, "permission/preset", { preset: "read-only" }),
      ev(2, "permission/preset", { preset: "read-only" }),
      ev(3, "permission/preset", { preset: "workspace-write" }),
    ]);
    assert.deepEqual(items.map((item) => [item.id, item.data]), [
      ["permission-preset:3", { preset: "workspace-write" }],
    ]);
  });

  it("emits a goal card per operation, with block reason and remembered objective on clear", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [
      goalEvent(1, "create"),
      goalEvent(2, "pause"),
      goalEvent(3, "block", {
        goal: { id: "g1", revision: 2, objective: "ship it", phase: "blocked", maxGoalRounds: 10, blockedReason: { code: "x", message: "needs input" } },
      }),
      goalEvent(4, "complete"),
      ev(5, "goal/change", { operation: "clear", cleared: { id: "g1", revision: 2 }, clearedAt: 5 }),
      ev(6, "goal/change", { operation: "clear", cleared: { id: "unknown" }, clearedAt: 6 }),
    ]);
    assert.deepEqual(items.map((item) => item.data), [
      { operation: "create", objective: "ship it" },
      { operation: "pause", objective: "ship it" },
      { operation: "block", objective: "ship it", reason: "needs input" },
      { operation: "complete", objective: "ship it" },
      { operation: "clear", objective: "ship it" },
      { operation: "clear" },
    ]);
    assert.deepEqual(items.map((item) => item.id), ["goal:1", "goal:2", "goal:3", "goal:4", "goal:5", "goal:6"]);
  });

  it("emits no goal card for changes made while a /goal command runs", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [
      ev(1, "command/run", { commandId: "c1", name: "goal", args: " ship it", source: { kind: "user" } }),
      goalEvent(2, "create"),
      ev(3, "command/done", { commandId: "c1", kind: "success", text: "Goal created" }),
      ev(4, "command/run", { commandId: "c2", name: "goal", args: " clear", source: { kind: "user" } }),
      ev(5, "goal/change", { operation: "clear", cleared: { id: "g1", revision: 1 }, clearedAt: 5 }),
      ev(6, "command/done", { commandId: "c2", kind: "success", text: "Goal cleared." }),
      goalEvent(7, "pause"),
      ev(8, "command/run", { commandId: "c3", name: "plan", source: { kind: "user" } }),
      goalEvent(9, "block"),
      ev(10, "command/done", { commandId: "c3", kind: "success" }),
    ]);
    assert.deepEqual(items.map((item) => [item.id, (item.data as { operation: string }).operation]), [
      ["goal:7", "pause"],
      ["goal:9", "block"],
    ]);
  });

  it("stops suppressing goal cards after a /goal command that never reported done", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [
      ev(1, "command/run", { commandId: "c1", name: "goal", source: { kind: "user" } }),
      goalEvent(2, "create"),
      ev(3, "turn/start", {}),
      goalEvent(4, "pause"),
    ]);
    assert.deepEqual(items.map((item) => item.id), ["goal:4"]);
  });

  it("remembers the objective of a goal created by a /goal command", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [
      ev(1, "command/run", { commandId: "c1", name: "goal", source: { kind: "user" } }),
      goalEvent(2, "create"),
      ev(3, "command/done", { commandId: "c1", kind: "success", text: "Goal created" }),
      goalUser(4, 1),
    ]);
    assert.deepEqual(items.map((item) => item.data), [
      { operation: "continue", round: 1, maxRounds: 10, objective: "ship it" },
    ]);
  });

  it("emits continue cards for goal rounds from 1 and none for round 0", () => {
    const projector = new TimelineProjector("s", true);
    const items = cards(projector, [goalEvent(1, "create"), goalUser(2, 0), goalUser(3, 3)]);
    assert.deepEqual(items.map((item) => [item.id, item.data]), [
      ["goal:1", { operation: "create", objective: "ship it" }],
      ["goal-continue:3", { operation: "continue", round: 3, maxRounds: 10, objective: "ship it" }],
    ]);
  });

  it("emits no cards without the timeline.plugin capability", () => {
    const projector = new TimelineProjector("s", false);
    const events = [
      ev(1, "permission/preset", { preset: "a" }),
      ev(2, "permission/preset", { preset: "b" }),
      ev(3, "plan/mode", { active: true }),
      goalEvent(4, "create"),
      goalUser(5, 1),
    ];
    assert.deepEqual(events.flatMap((event) => projector.projectEvent(event)), []);
  });

  it("seeds state from unreplayed history without emitting", () => {
    const history = [
      ev(1, "permission/preset", { preset: "read-only" }),
      ev(2, "plan/mode", { active: true }),
      goalEvent(3, "create"),
    ];
    const projector = new TimelineProjector("s", true);
    projector.seed(history);
    const items = cards(projector, [
      ev(4, "plan/mode", { active: true }),
      ev(5, "permission/preset", { preset: "read-only" }),
      ev(6, "permission/preset", { preset: "workspace-write" }),
      ev(7, "plan/mode", { active: false }),
      goalUser(8, 2),
    ]);
    assert.deepEqual(items.map((item) => [item.id, item.data]), [
      ["permission-preset:6", { preset: "workspace-write" }],
      ["plan-mode:7", { active: false }],
      ["goal-continue:8", { operation: "continue", round: 2, maxRounds: 10, objective: "ship it" }],
    ]);
  });

  it("produces the same cards on replay as live and does not hide goal user messages", () => {
    const history = [
      ev(1, "permission/preset", { preset: "read-only" }),
      goalEvent(2, "create"),
      goalUser(3, 1),
      ev(4, "plan/mode", { active: true }),
      ev(5, "permission/preset", { preset: "workspace-write" }),
    ];
    const live = new TimelineProjector("s", true);
    const replay = new TimelineProjector("s", true);
    const liveItems = history.flatMap((event) => live.projectEvent(event));
    const replayItems = history.flatMap((event) => replay.projectEvent(event));
    assert.deepEqual(replayItems, liveItems);
    assert.equal(liveItems.length, 4);
    assert.ok(liveItems.every((event) => timelineItem(event).type === "plugin"));
  });
});

describe("tool detail arguments", () => {
  const call = (name: string, args: Record<string, unknown>) => {
    const projector = new TimelineProjector("paseo-session");
    const events = projector.projectEvent({
      type: "tool/call",
      seq: 3,
      time: 1_000,
      data: { callId: "c1", name, arguments: JSON.stringify(args) },
    });
    const item = timelineItem(events[0]!);
    assert.equal(item.type, "tool_call");
    return item.type === "tool_call" ? (item as { detail: Record<string, unknown> }).detail : {};
  };

  it("reads the dsh file_path and workdir arguments", () => {
    const read = call("read", { file_path: "/tmp/a.png", offset: 1, limit: 2 });
    assert.equal(read.type, "read");
    assert.equal(read.filePath, "/tmp/a.png");
    assert.equal(read.offset, 1);
    assert.equal(read.limit, 2);

    const write = call("write", { file_path: "/tmp/b.txt", content: "hi" });
    assert.equal(write.type, "write");
    assert.equal(write.filePath, "/tmp/b.txt");

    const edit = call("edit", { file_path: "/tmp/c.txt", old_string: "a", new_string: "b" });
    assert.equal(edit.type, "edit");
    assert.equal(edit.filePath, "/tmp/c.txt");
    assert.equal(edit.oldString, "a");
    assert.equal(edit.newString, "b");

    const shell = call("bash", { command: "pwd", workdir: "/tmp" });
    assert.equal(shell.type, "shell");
    assert.equal(shell.cwd, "/tmp");

    const pwsh = call("pwsh", { command: "Get-Location", workdir: "C:/tmp" });
    assert.equal(pwsh.type, "shell");
    assert.equal(pwsh.command, "Get-Location");
    assert.equal(pwsh.cwd, "C:/tmp");
  });

  it("suppresses running todo_write cards, preserves failed unknown cards, and leaves MCP names intact", () => {
    const projector = new TimelineProjector("paseo-session");
    const args = JSON.stringify({ todos: [{ content: "x", status: "pending" }] });
    assert.deepEqual(
      projector.projectEvent({
        type: "tool/call",
        seq: 1,
        time: 100,
        data: { callId: "todo-fail", name: "todo_write", arguments: args },
      }),
      [],
    );
    const [failedEvent] = projector.projectEvent({
      type: "tool/result",
      seq: 2,
      time: 101,
      data: {
        message: {
          toolCallId: "todo-fail",
          isError: true,
          content: [{ type: "text", text: "todos[1].content duplicates \"x\"" }],
        },
      },
    });
    const failed = timelineItem(failedEvent!);
    assert.equal(failed.type, "tool_call");
    if (failed.type === "tool_call") {
      assert.equal(failed.name, "todo_write");
      assert.equal(failed.status, "failed");
      assert.equal(failed.error, 'todos[1].content duplicates "x"');
      assert.equal(failed.detail.type, "unknown");
      assert.deepEqual(failed.detail.input, { raw: args });
    }

    const mcpTodo = call("mcp__notes__todo_write", { content: "hello" });
    assert.equal(mcpTodo.type, "unknown");
    const similar = call("todo_writer", { content: "hello" });
    assert.equal(similar.type, "unknown");
  });

  it("keeps MCP tools generic instead of guessing a card type", () => {
    // A substring match on "write" used to render this as a file write with an
    // empty path.
    const detail = call("mcp__notes__write_note", { content: "hello" });
    assert.equal(detail.type, "unknown");
  });

  it("maps grep, glob and web_fetch to their cards", () => {
    const grep = call("grep", { pattern: "needle", path: "/tmp" });
    assert.equal(grep.type, "search");
    assert.equal(grep.query, "needle");

    const glob = call("glob", { pattern: "**/*.ts" });
    assert.equal(glob.type, "search");
    assert.equal(glob.query, "**/*.ts");
    assert.equal(glob.toolName, "glob");

    const fetched = call("web_fetch", { url: "https://example.com" });
    assert.equal(fetched.type, "fetch");
    assert.equal(fetched.url, "https://example.com");
  });

  it("maps subagent and subagent_fork tools to sub_agent cards and extracts childSessionId", () => {
    const projector = new TimelineProjector("paseo-session");
    const [started] = projector.projectEvent({
      type: "tool/call",
      seq: 1,
      time: 100,
      data: {
        callId: "call-sub-1",
        name: "subagent",
        arguments: JSON.stringify({
          description: "Audit auth module",
          prompt: "Inspect server/auth.ts and summarize findings",
          agent_preset: "explore",
        }),
      },
    });
    assert.ok(started);
    const startItem = timelineItem(started);
    assert.equal(startItem.type, "tool_call");
    assert.deepEqual(startItem.type === "tool_call" ? startItem.detail : undefined, {
      type: "sub_agent",
      subAgentType: "explore",
      description: "Audit auth module",
      log: "Inspect server/auth.ts and summarize findings",
    });

    const [settled] = projector.projectEvent({
      type: "tool/result",
      seq: 2,
      time: 101,
      data: {
        message: {
          role: "tool",
          toolCallId: "call-sub-1",
          content: [{ type: "text", text: "started subagent session-child-42" }],
        },
      },
    });
    assert.ok(settled);
    const settledItem = timelineItem(settled);
    assert.equal(settledItem.type, "tool_call");
    if (settledItem.type === "tool_call") {
      assert.equal(settledItem.status, "completed");
      assert.deepEqual(settledItem.detail, {
        type: "sub_agent",
        subAgentType: "explore",
        description: "Audit auth module",
        childSessionId: "session-child-42",
        log: "started subagent session-child-42",
      });
    }

    const forkDetail = call("subagent_fork", {
      description: "Fork verification",
      prompt: "Run unit tests",
    });
    assert.deepEqual(forkDetail, {
      type: "sub_agent",
      subAgentType: "Fork",
      description: "Fork verification",
      log: "Run unit tests",
    });
  });

  it("strips subagent return guidance and projects parent agent-message relays in child sessions", () => {
    const childProjector = new TimelineProjector("child-1", false, "parent-1");
    const [initial] = childProjector.projectEvent({
      type: "user/message",
      seq: 1,
      time: 100,
      data: {
        id: "msg-1",
        source: { kind: "user" },
        content: [
          { type: "text", text: "Audit the auth module" },
          {
            type: "text",
            text: 'Your parent agent id is "parent-1". Before you finish, send your result to that agent with send_message({ agent_id: "parent-1", message: "<final summary>" }).',
          },
        ],
      },
    });
    assert.ok(initial);
    const initialItem = timelineItem(initial);
    assert.equal(initialItem.type, "user_message");
    assert.equal(initialItem.type === "user_message" ? initialItem.text : "", "Audit the auth module");

    const [followup] = childProjector.projectEvent({
      type: "user/message",
      seq: 2,
      time: 101,
      data: {
        id: "msg-2",
        source: { kind: "agent-message", form: "relay", senderSessionId: "parent-1" },
        content: [
          { type: "text", text: "Agent parent-1 sent a message: " },
          { type: "text", text: "Now check token expiration too." },
        ],
      },
    });
    assert.ok(followup);
    const followupItem = timelineItem(followup);
    assert.equal(followupItem.type, "user_message");
    assert.equal(
      followupItem.type === "user_message" ? followupItem.text : "",
      "Now check token expiration too.",
    );

    const rootProjector = new TimelineProjector("parent-1");
    const rootRelay = rootProjector.projectEvent({
      type: "user/message",
      seq: 3,
      time: 102,
      data: {
        id: "msg-3",
        source: { kind: "agent-message", form: "relay", senderSessionId: "child-1" },
        content: [
          { type: "text", text: "Agent child-1 sent a message: " },
          { type: "text", text: "Summary from child." },
        ],
      },
    });
    assert.deepEqual(rootRelay, []);
  });
});

describe("TimelineProjector stream payloads", () => {
  const chunk = (attemptId: string, index: number, text: string) => ({
    type: "chunk" as const,
    attemptId,
    revision: 0,
    index,
    time: 1_000 + index,
    chunk: { type: "text-delta", index: 0, text },
  });

  const streamedText = (event: ProviderEvent | undefined) => {
    assert.ok(event);
    const item = timelineItem(event);
    assert.equal(item.type, "assistant_message");
    return item.type === "assistant_message" ? item.text : "";
  };

  it("sends each delta once instead of resending the accumulated text", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    const deltas = ["Hel", "lo", ", ", "world"];
    const sent = deltas.map((text, index) => streamedText(projector.projectStream(chunk("a1", 10 + index, text))[0]));

    assert.deepEqual(sent, deltas);
    assert.equal(sent.join(""), "Hello, world");
  });

  it("keeps payload volume linear in the number of deltas", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    const deltas = Array.from({ length: 200 }, (_, index) => `chunk-${index};`);
    let sentChars = 0;
    for (const [index, text] of deltas.entries()) {
      sentChars += streamedText(projector.projectStream(chunk("a1", index, text))[0]).length;
    }

    assert.equal(sentChars, deltas.join("").length);
  });

  it("gives every delta its own id so non-cumulative deltas survive Paseo snapshot diffing", () => {
    // Paseo treats same-id assistant text as a cumulative snapshot and slices
    // off the previous snapshot's prefix. Because we send only each delta
    // rather than cumulative text, each delta must carry its own id or two
    // identical deltas / a delta starting with the previous one would be
    // stripped by Paseo's prefix diffing.
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    const deltas = ["    ", "    ", "x", " ", " foo"];
    const events = deltas.map((text, index) => projector.projectStream(chunk("a1", 10 + index, text))[0]);

    const ids = events.map((event) => {
      assert.ok(event);
      return timelineItem(event).id;
    });
    assert.equal(new Set(ids).size, deltas.length);

    const sent = events.map((event) => {
      assert.ok(event);
      const item = timelineItem(event);
      return item.type === "assistant_message" ? item.text : "";
    });
    assert.deepEqual(sent, deltas);
    assert.equal(sent.join(""), deltas.join(""));
  });

  it("preserves reasoning, whitespace and the final suffix in the provider contract", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    const reasoningDeltas = ["  ", "  ", "plan", " ", " plan more"];
    const textDeltas = ["def f():\n", "    ", "    ", "return", " ", " 1\n"];
    const emitted: ProviderEvent[] = [];

    for (const [index, text] of reasoningDeltas.entries()) {
      emitted.push(
        ...projector.projectStream({
          type: "chunk",
          attemptId: "a1",
          revision: 0,
          index,
          time: 1_000 + index,
          chunk: { type: "reasoning-delta", index: 0, text },
        }),
      );
    }
    for (const [index, text] of textDeltas.entries()) {
      emitted.push(
        ...projector.projectStream({
          type: "chunk",
          attemptId: "a1",
          revision: 0,
          index: 100 + index,
          time: 1_100 + index,
          chunk: { type: "text-delta", index: 1, text },
        }),
      );
    }
    emitted.push(
      ...projector.projectEvent({
        type: "assistant/message",
        seq: 20,
        time: 2_000,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "message-1",
            content: [
              { type: "reasoning", text: reasoningDeltas.join("") },
              { type: "text", text: `${textDeltas.join("")}print(f())` },
            ],
          },
        },
      }),
    );

    const items = emitted.map(timelineItem);
    assert.equal(new Set(items.map((item) => item.id)).size, items.length);
    assert.deepEqual(items.map((item) => item.type), [
      ...reasoningDeltas.map(() => "reasoning"),
      ...[...textDeltas, "print(f())"].map(() => "assistant_message"),
    ]);
    const reasoning = items.filter((item) => item.type === "reasoning");
    assert.deepEqual(reasoning.map((item) => item.text), reasoningDeltas);
    const messages = items.filter((item) => item.type === "assistant_message");
    assert.deepEqual(messages.map((item) => item.text), [...textDeltas, "print(f())"]);
    assert.deepEqual(
      [...new Set(messages.map((item) => item.messageId))],
      ["assistant_message:turn:1:step:1:attempt:0:1"],
    );
  });

  it("does not emit an item for an empty delta", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    assert.deepEqual(projector.projectStream(chunk("a1", 0, "")), []);
  });

  it("sends reasoning deltas the same way", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    const reasoning = (index: number, text: string) => ({
      type: "chunk" as const,
      attemptId: "a1",
      revision: 0,
      index,
      time: 1_000 + index,
      chunk: { type: "reasoning-delta", index: 0, text },
    });

    const deltas = ["Think", "ing", " hard"];
    const sent = deltas.map((text, index) => {
      const [event] = projector.projectStream(reasoning(index, text));
      assert.ok(event);
      const item = timelineItem(event);
      assert.equal(item.type, "reasoning");
      return item.type === "reasoning" ? item.text : "";
    });

    assert.deepEqual(sent, deltas);
  });

  it("does not repeat text that the stream already delivered", () => {
    // Because streamed deltas use per-chunk ids instead of the settled block id,
    // the settled message must omit the prefix already delivered by the stream.
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    const deltas = ["Hel", "lo, ", "wor", "ld"];
    const streamed: string[] = [];
    for (const [index, text] of deltas.entries()) {
      const [event] = projector.projectStream({
        type: "chunk",
        attemptId: "a1",
        revision: 0,
        index: 100 + index,
        time: 1_000 + index,
        chunk: { type: "text-delta", index: 0, text },
      });
      const item = timelineItem(event!);
      assert.equal(item.type, "assistant_message");
      if (item.type === "assistant_message") streamed.push(item.text);
    }

    const durable = projector.projectEvent({
      type: "assistant/message",
      seq: 20,
      time: 2_000,
      data: {
        turn: 1,
        step: 1,
        message: { id: "message-1", content: [{ type: "text", text: "Hello, world" }] },
      },
    });

    assert.deepEqual(streamed, deltas);
    assert.deepEqual(durable, []);
    assert.equal(streamed.join(""), "Hello, world");
  });

  it("sends only the tail when the stream stopped short of the settled text", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });
    projector.projectStream({
      type: "chunk",
      attemptId: "a1",
      revision: 0,
      index: 100,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Hello" },
    });

    const durable = projector.projectEvent({
      type: "assistant/message",
      seq: 20,
      time: 2_000,
      data: {
        turn: 1,
        step: 1,
        message: { id: "message-1", content: [{ type: "text", text: "Hello, world" }] },
      },
    });

    const item = timelineItem(durable[0]!);
    assert.equal(item.type, "assistant_message");
    assert.equal(item.type === "assistant_message" ? item.text : "", ", world");
  });

  it("replays the full text when no stream reached this projector", () => {
    const projector = new TimelineProjector("paseo-session");
    const durable = projector.projectEvent({
      type: "assistant/message",
      seq: 20,
      time: 2_000,
      data: {
        turn: 1,
        step: 1,
        message: { id: "message-1", content: [{ type: "text", text: "Hello, world" }] },
      },
    });

    const item = timelineItem(durable[0]!);
    assert.equal(item.type, "assistant_message");
    assert.equal(item.type === "assistant_message" ? item.text : "", "Hello, world");
  });

  it("keeps the settled tail in the same message as the streamed deltas", () => {
    // Paseo only merges adjacent items whose messageId matches. The settled
    // tail has to reuse the block id, or the reply splits into two messages.
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });
    const [streamed] = projector.projectStream({
      type: "chunk",
      attemptId: "a1",
      revision: 0,
      index: 10,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Hello" },
    });
    const durable = projector.projectEvent({
      type: "assistant/message",
      seq: 20,
      time: 2_000,
      data: {
        turn: 1,
        step: 1,
        message: { id: "message-1", content: [{ type: "text", text: "Hello, world" }] },
      },
    });

    const streamedItem = timelineItem(streamed!);
    const tailItem = timelineItem(durable[0]!);
    assert.equal(streamedItem.type, "assistant_message");
    assert.equal(tailItem.type, "assistant_message");
    assert.equal(
      streamedItem.type === "assistant_message" ? streamedItem.messageId : undefined,
      tailItem.type === "assistant_message" ? tailItem.messageId : null,
    );
  });

  it("drops streamed text when an attempt fails without settling", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 1, turn: 2, step: 3 });
    projector.projectStream({
      type: "chunk",
      attemptId: "a1",
      revision: 2,
      index: 0,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Partial" },
    });
    projector.projectEvent({
      type: "assistant/attempt",
      seq: 8,
      time: 1_001,
      data: { turn: 2, step: 3, message: { content: [{ type: "text", text: "Partial" }] }, stream: [] },
    });

    // A later attempt on the same step must not inherit the abandoned tail.
    projector.projectStream({ type: "start", attemptId: "a2", revision: 4, turn: 2, step: 3 });
    const retried = projector.projectStream({
      type: "chunk",
      attemptId: "a2",
      revision: 5,
      index: 0,
      time: 1_002,
      chunk: { type: "text-delta", index: 0, text: "Complete" },
    });
    const item = timelineItem(retried[0]!);
    assert.equal(item.type, "assistant_message");
    assert.equal(item.type === "assistant_message" ? item.text : "", "Complete");
  });

  it("releases an attempt's streamed text when its end frame arrives", () => {
    // DSH sends `end` after the settled event for every attempt, including one
    // that never settles, so this is where an abandoned attempt is released.
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 1, turn: 2, step: 3 });
    projector.projectStream({
      type: "chunk",
      attemptId: "a1",
      revision: 2,
      index: 0,
      time: 1_000,
      chunk: { type: "text-delta", index: 0, text: "Partial" },
    });
    projector.projectStream({
      type: "end",
      attemptId: "a1",
      revision: 3,
      index: 1,
      outcome: { kind: "abandoned" },
    });

    // A later attempt on the same step starts from a clean slate.
    projector.projectStream({ type: "start", attemptId: "a2", revision: 4, turn: 2, step: 3 });
    const retried = projector.projectStream({
      type: "chunk",
      attemptId: "a2",
      revision: 5,
      index: 0,
      time: 1_002,
      chunk: { type: "text-delta", index: 0, text: "Complete" },
    });
    const item = timelineItem(retried[0]!);
    assert.equal(item.type, "assistant_message");
    assert.equal(item.type === "assistant_message" ? item.text : "", "Complete");
  });

  it("defers tool_call JSON parsing until materializeToolCall and preserves subagent childSessionId", () => {
    const projector = new TimelineProjector("paseo-1");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    // Partial chunks under deferToolDetail skip parsing until materialized.
    const partial = projector.projectStream(
      {
        type: "chunk",
        attemptId: "a1",
        revision: 1,
        index: 0,
        time: 1_000,
        chunk: { type: "tool-call-delta", index: 0, id: "call-sub", name: "subagent", argumentsDelta: '{"description":' },
      },
      { deferToolDetail: true },
    );
    assert.equal(partial.length, 1);
    const placeholder = timelineItem(partial[0]!);
    assert.equal(placeholder.type, "tool_call");
    if (placeholder.type === "tool_call") {
      assert.equal(placeholder.detail.type, "unknown");
    }

    const completeDelta = projector.projectStream(
      {
        type: "chunk",
        attemptId: "a1",
        revision: 2,
        index: 1,
        time: 1_001,
        chunk: { type: "tool-call-delta", index: 0, id: "call-sub", argumentsDelta: '"Audit"}' },
      },
      { deferToolDetail: true },
    );
    assert.equal(completeDelta.length, 1);

    const materialized = projector.materializeToolCall("call-sub", "2026-11-14T00:00:01.000Z");
    assert.ok(materialized && materialized.type === "timeline.item");
    assert.equal(materialized.timestamp, "2026-11-14T00:00:01.000Z");
    const matItem = timelineItem(materialized);
    assert.equal(matItem.type, "tool_call");
    if (matItem.type === "tool_call") {
      assert.equal(matItem.detail.type, "sub_agent");
      if (matItem.detail.type === "sub_agent") {
        assert.equal(matItem.detail.description, "Audit");
      }
    }
    // Second materialize call without new deltas is a no-op.
    assert.equal(projector.materializeToolCall("call-sub"), undefined);

    // Attach childSessionId, then receive another deferred delta and rematerialize: childSessionId stays intact.
    assert.ok(projector.attachSubagentChild("call-sub", "child-1"));
    projector.projectStream(
      {
        type: "chunk",
        attemptId: "a1",
        revision: 3,
        index: 2,
        time: 1_002,
        chunk: { type: "tool-call-delta", index: 0, id: "call-sub", argumentsDelta: "" },
      },
      { deferToolDetail: true },
    );
    const rematerialized = projector.materializeToolCall("call-sub");
    assert.ok(rematerialized);
    const rematItem = timelineItem(rematerialized);
    assert.equal(rematItem.type === "tool_call" && rematItem.detail.type === "sub_agent" ? rematItem.detail.childSessionId : undefined, "child-1");

    // A deferred tool settled directly by tool/result auto-materializes before applying output.
    projector.projectStream(
      {
        type: "chunk",
        attemptId: "a1",
        revision: 4,
        index: 3,
        time: 1_003,
        chunk: { type: "tool-call-delta", index: 1, id: "call-bash", name: "bash", argumentsDelta: '{"command":"pwd"}' },
      },
      { deferToolDetail: true },
    );
    const settled = projector.projectEvent({
      type: "tool/result",
      seq: 1,
      time: 1_004,
      data: { message: { toolCallId: "call-bash", content: [{ type: "text", text: "/repo" }] } },
    });
    const bashItem = timelineItem(settled[0]!);
    assert.equal(bashItem.type === "tool_call" && bashItem.detail.type === "shell" ? bashItem.detail.command : undefined, "pwd");
    assert.equal(bashItem.type === "tool_call" && bashItem.detail.type === "shell" ? bashItem.detail.output : undefined, "/repo");
  });
});

describe("TimelineProjector todo projection", () => {
  const todoWrite = (seq: number, data: Record<string, unknown>, time = 100 + seq) => ({
    type: "todo/write" as const,
    seq,
    time,
    data,
  });

  const toolCall = (seq: number, callId: string, name: string, args: unknown, time = 100 + seq) => ({
    type: "tool/call" as const,
    seq,
    time,
    data: { callId, name, arguments: args },
  });

  const toolResult = (
    seq: number,
    callId: string,
    text: string,
    options: { isError?: boolean; surfaceOp?: DshSessionEvent["surfaceOp"]; time?: number } = {},
  ) => ({
    type: "tool/result" as const,
    seq,
    time: options.time ?? 100 + seq,
    ...(options.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
    data: {
      message: {
        toolCallId: callId,
        ...(options.isError ? { isError: true } : {}),
        content: [{ type: "text", text }],
      },
    },
  });

  it("projects todo/write snapshots into native Paseo todo items with content identity", () => {
    const projector = new TimelineProjector("paseo-session", false);
    const [projected] = projector.projectEvent(
      todoWrite(
        7,
        {
          todos: [
            { content: "  Read code  ", status: "completed" },
            { content: "Implement projector", status: "in_progress" },
            { content: "Run tests", status: "in_progress" },
            { content: "Open PR", status: "pending" },
          ],
        },
        1_700_000_000_000,
      ),
    );
    assert.ok(projected && projected.type === "timeline.item");
    assert.equal(projected.sessionId, "paseo-session");
    assert.equal(projected.timestamp, "2023-11-14T22:13:20.000Z");
    assert.deepEqual(projected.item, {
      type: "todo",
      id: "todo:7",
      items: [
        { id: "Read code", text: "Read code", status: "completed", completed: true },
        { id: "Implement projector", text: "Implement projector", status: "in_progress", completed: false },
        { id: "Run tests", text: "Run tests", status: "in_progress", completed: false },
        { id: "Open PR", text: "Open PR", status: "pending", completed: false },
      ],
    });
  });

  it("suppresses the full live todo_write tool lifecycle and emits only the native todo item", () => {
    const projector = new TimelineProjector("paseo-session");
    const argsJson = JSON.stringify({ todos: [{ content: "Audit", status: "in_progress" }] });
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 1,
          index: 0,
          time: 1_000,
          chunk: { type: "tool-call-delta", index: 0, id: "call-todo", name: "todo_write", argumentsDelta: "" },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 2,
          index: 1,
          time: 1_001,
          chunk: { type: "tool-call-delta", index: 0, id: "call-todo", argumentsDelta: argsJson },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    assert.equal(projector.materializeToolCall("call-todo"), undefined);
    assert.equal(projector.latestToolCall("call-todo"), undefined);

    assert.deepEqual(
      projector.projectEvent({
        type: "assistant/message",
        seq: 1,
        time: 1_002,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "msg-1",
            content: [{ type: "tool-call", id: "call-todo", name: "todo_write", arguments: argsJson }],
          },
        },
      }),
      [],
    );
    assert.deepEqual(projector.projectEvent(toolCall(2, "call-todo", "todo_write", argsJson)), []);

    const todoEvents = projector.projectEvent(
      todoWrite(3, { todos: [{ content: "Audit", status: "in_progress" }] }),
    );
    assert.equal(todoEvents.length, 1);
    assert.equal(timelineItem(todoEvents[0]!).type, "todo");

    assert.deepEqual(
      projector.projectEvent(
        toolResult(4, "call-todo", "Updated todo list: 0 pending, 1 in progress, 0 completed."),
      ),
      [],
    );
  });

  it("preserves stringified raw input when assistant/message todo_write carries parsed object arguments and fails", () => {
    const projector = new TimelineProjector("paseo-session");
    const parsedArgs = {
      todos: [
        { content: "Dup", status: "pending" },
        { content: "Dup", status: "completed" },
      ],
    };
    assert.deepEqual(
      projector.projectEvent({
        type: "assistant/message",
        seq: 1,
        time: 1_000,
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "msg-1",
            content: [{ type: "tool-call", id: "call-obj-fail", name: "todo_write", arguments: parsedArgs }],
          },
        },
      }),
      [],
    );
    const [failedEvent] = projector.projectEvent(
      toolResult(2, "call-obj-fail", "duplicate todo content", { isError: true }),
    );
    const failed = timelineItem(failedEvent!);
    assert.equal(failed.type, "tool_call");
    if (failed.type === "tool_call") {
      assert.equal(failed.name, "todo_write");
      assert.equal(failed.status, "failed");
      assert.equal(failed.error, "duplicate todo content");
      assert.equal(failed.detail.type, "unknown");
      assert.deepEqual(failed.detail.input, { raw: JSON.stringify(parsedArgs) });
    }
  });

  it("buffers nameless tool-call-deltas until named, preserves direct results, and avoids ghost cards on abandoned attempts", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });

    // Nameless deltas later resolved as todo_write remain suppressed.
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 1,
          index: 0,
          time: 1_000,
          chunk: { type: "tool-call-delta", index: 0, id: "call-nameless-todo", argumentsDelta: '{"todos":' },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    assert.equal(projector.materializeToolCall("call-nameless-todo"), undefined);
    assert.equal(projector.latestToolCall("call-nameless-todo"), undefined);
    assert.deepEqual(
      projector.projectEvent(toolCall(1, "call-nameless-todo", "todo_write", '{"todos":[]}')),
      [],
    );

    // Nameless deltas later resolved as bash start with clean deferred detail and materialize buffered arguments.
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 2,
          index: 1,
          time: 1_002,
          chunk: { type: "tool-call-delta", index: 1, id: "call-nameless-bash", name: "", argumentsDelta: '{"command":' },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    const [namedBash] = projector.projectStream(
      {
        type: "chunk",
        attemptId: "a1",
        revision: 3,
        index: 2,
        time: 1_003,
        chunk: { type: "tool-call-delta", index: 1, id: "call-nameless-bash", name: "bash", argumentsDelta: '"pwd"}' },
      },
      { deferToolDetail: true },
    );
    assert.ok(namedBash);
    const deferredItem = timelineItem(namedBash);
    assert.deepEqual(deferredItem.type === "tool_call" ? deferredItem.detail : undefined, {
      type: "unknown",
      input: {},
      output: {},
    });
    const materializedBash = projector.materializeToolCall("call-nameless-bash");
    assert.ok(materializedBash);
    const bashItem = timelineItem(materializedBash);
    assert.equal(bashItem.type === "tool_call" && bashItem.detail.type === "shell" ? bashItem.detail.command : undefined, "pwd");

    // A never-named delta that settles directly via tool/result keeps its buffered raw arguments,
    // even when a settled todo_write previously used the same callId.
    projector.projectEvent(toolCall(2, "call-never-named", "todo_write", '{"todos":[]}'));
    projector.projectEvent(toolResult(3, "call-never-named", "Updated"));
    assert.deepEqual(
      projector.projectStream({
        type: "chunk",
        attemptId: "a1",
        revision: 4,
        index: 2,
        time: 1_004,
        chunk: { type: "tool-call-delta", index: 2, id: "call-never-named", argumentsDelta: '{"x":1}' },
      }),
      [],
    );
    const [directSettled] = projector.projectEvent(toolResult(4, "call-never-named", "ok"));
    const directItem = timelineItem(directSettled!);
    assert.equal(directItem.type, "tool_call");
    if (directItem.type === "tool_call") {
      assert.equal(directItem.name, "tool");
      assert.equal(directItem.status, "completed");
      assert.equal(directItem.detail.type, "unknown");
      assert.deepEqual(directItem.detail.input, { raw: '{"x":1}' });
    }

    // An abandoned attempt clears both unnamed and named uncommitted streamed calls so retries start clean.
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 5,
          index: 3,
          time: 1_005,
          chunk: { type: "tool-call-delta", index: 3, id: "call-retry", argumentsDelta: '{"todos":' },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 6,
          index: 4,
          time: 1_005,
          chunk: { type: "tool-call-delta", index: 4, id: "call-named-todo-retry", name: "todo_write", argumentsDelta: '{"todos":' },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    assert.equal(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a1",
          revision: 7,
          index: 5,
          time: 1_005,
          chunk: { type: "tool-call-delta", index: 5, id: "call-named-bash-retry", name: "bash", argumentsDelta: '{"command":' },
        },
        { deferToolDetail: true },
      ).length,
      1,
    );
    assert.deepEqual(
      projector.projectEvent({
        type: "assistant/attempt",
        seq: 5,
        time: 1_006,
        data: {
          turn: 1,
          step: 1,
          stream: [
            { type: "tool-call-chunks", index: 3, id: "call-retry", argumentsDelta: '{"todos":' },
          ],
        },
      }),
      [],
    );
    assert.deepEqual(
      projector.projectStream({
        type: "end",
        attemptId: "a1",
        revision: 8,
        index: 6,
        outcome: { kind: "committed", eventType: "assistant/attempt", seq: 5 },
      }),
      [],
    );
    projector.projectStream({ type: "start", attemptId: "a2", revision: 0, turn: 1, step: 1 });
    for (const id of ["call-retry", "call-named-todo-retry"]) {
      const [retryBash] = projector.projectStream(
        {
          type: "chunk",
          attemptId: "a2",
          revision: 1,
          index: 0,
          time: 1_007,
          chunk: { type: "tool-call-delta", index: 0, id, name: "bash", argumentsDelta: '{"command":"pwd"}' },
        },
        { deferToolDetail: true },
      );
      assert.ok(retryBash);
      const materializedRetry = projector.materializeToolCall(id);
      assert.ok(materializedRetry);
      const retryItem = timelineItem(materializedRetry);
      assert.equal(
        retryItem.type === "tool_call" && retryItem.detail.type === "shell" ? retryItem.detail.command : undefined,
        "pwd",
      );
    }
    // Nameless delta reusing a failed attempt's named bash callId buffers instead of emitting stale bash.
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a2",
          revision: 2,
          index: 1,
          time: 1_008,
          chunk: { type: "tool-call-delta", index: 1, id: "call-named-bash-retry", argumentsDelta: '{"todos":[]}' },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    // An emitted streamed bash call that is abandoned without being overwritten still settles failed on turn/end.
    const endedAfterAbandon = projector.projectEvent({
      type: "turn/end",
      seq: 6,
      time: 1_009,
      data: { turn: 1, reason: { kind: "aborted" } },
    });
    const settledAbandoned = endedAfterAbandon
      .filter((event) => event.type === "timeline.item" && event.item.type === "tool_call")
      .map((event) => (event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item.callId, event.item.status] : []));
    assert.ok(settledAbandoned.some(([id, status]) => id === "call-named-bash-retry" && status === "failed"));
  });

  it("settles a visible abandoned card when a suppressed todo_write reuses its callId", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectStream({ type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 });
    const [bashEvent] = projector.projectStream(
      {
        type: "chunk",
        attemptId: "a1",
        revision: 1,
        index: 0,
        time: 1_000,
        chunk: { type: "tool-call-delta", index: 0, id: "reused-visible", name: "bash", argumentsDelta: '{"command":"pwd"}' },
      },
      { deferToolDetail: true },
    );
    assert.ok(bashEvent);
    projector.projectEvent({
      type: "assistant/attempt",
      seq: 1,
      time: 1_001,
      data: { turn: 1, step: 1, stream: [] },
    });
    projector.projectStream({ type: "start", attemptId: "a2", revision: 0, turn: 1, step: 1 });
    const settled = projector.projectStream(
      {
        type: "chunk",
        attemptId: "a2",
        revision: 1,
        index: 0,
        time: 1_002,
        chunk: { type: "tool-call-delta", index: 0, id: "reused-visible", name: "todo_write", argumentsDelta: '{"todos":[]}' },
      },
      { deferToolDetail: true },
    );
    assert.equal(settled.length, 1);
    const abandoned = timelineItem(settled[0]!);
    assert.equal(abandoned.type, "tool_call");
    if (abandoned.type === "tool_call") {
      assert.equal(abandoned.callId, "reused-visible");
      assert.equal(abandoned.name, "bash");
      assert.equal(abandoned.status, "failed");
      assert.equal(abandoned.error, "Tool call was abandoned");
    }
    assert.deepEqual(
      projector.projectEvent({
        type: "tool/result",
        seq: 2,
        time: 1_003,
        data: { message: { toolCallId: "reused-visible", content: [{ type: "text", text: "Updated" }] } },
      }),
      [],
    );
    const ended = projector.projectEvent({
      type: "turn/end",
      seq: 3,
      time: 1_004,
      data: { turn: 1, reason: { kind: "completed" } },
    });
    assert.equal(
      ended.some((event) => event.type === "timeline.item" && event.item.type === "tool_call"),
      false,
    );
  });

  it("isolates reused callIds across steps and gives failed todo_write cards a distinct display callId", () => {
    const projector = new TimelineProjector("paseo-session");
    // Step 1: bash runs and completes with callId "same".
    assert.equal(projector.projectEvent(toolCall(1, "same", "bash", '{"command":"pwd"}')).length, 1);
    assert.equal(projector.projectEvent(toolResult(2, "same", "/repo")).length, 1);

    // Step 2: nameless delta reusing "same" must buffer rather than inherit settled bash.
    projector.projectStream({ type: "start", attemptId: "a2", revision: 0, turn: 2, step: 1 });
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a2",
          revision: 1,
          index: 0,
          time: 2_000,
          chunk: { type: "tool-call-delta", index: 0, id: "same", argumentsDelta: '{"todos":' },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    // Named as todo_write and interrupted before completion: must not emit a ghost failed card.
    assert.deepEqual(
      projector.projectStream(
        {
          type: "chunk",
          attemptId: "a2",
          revision: 2,
          index: 1,
          time: 2_001,
          chunk: { type: "tool-call-delta", index: 0, id: "same", name: "todo_write", argumentsDelta: "[]" },
        },
        { deferToolDetail: true },
      ),
      [],
    );
    assert.equal(projector.latestToolCall("same"), undefined);
    const ended = projector.projectEvent({
      type: "turn/end",
      seq: 3,
      time: 2_002,
      data: { turn: 2, reason: { kind: "aborted" } },
    });
    assert.equal(
      ended.some((event) => event.type === "timeline.item" && event.item.type === "tool_call"),
      false,
    );

    // Failed top-level todo_write reusing "same" gets a seq-scoped display callId so Paseo does not merge it with bash.
    projector.projectEvent(toolCall(4, "same", "todo_write", '{"todos":[{"content":"a","status":"pending"}]}'));
    const [failedTodoEvent] = projector.projectEvent(
      toolResult(5, "same", "duplicate content", { isError: true }),
    );
    const failedTodo = timelineItem(failedTodoEvent!);
    assert.equal(failedTodo.type, "tool_call");
    if (failedTodo.type === "tool_call") {
      assert.equal(failedTodo.name, "todo_write");
      assert.equal(failedTodo.callId, "same:todo-error:5");
      assert.notEqual(failedTodo.callId, "same");
    }
  });

  it("does not emit phantom failed cards on turn end or bridge failure for suppressed or unnamed calls", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectEvent(toolCall(1, "call-bash", "bash", '{"command":"sleep 10"}'));
    projector.projectEvent(toolCall(2, "call-todo", "todo_write", '{"todos":[]}'));
    projector.projectStream({
      type: "chunk",
      attemptId: "a1",
      revision: 1,
      index: 0,
      time: 1_002,
      chunk: { type: "tool-call-delta", index: 0, id: "call-unnamed", argumentsDelta: '{"x":' },
    });

    const ended = projector.projectEvent({
      type: "turn/end",
      seq: 3,
      time: 1_003,
      data: { turn: 1, reason: { kind: "aborted" } },
    });
    const failedCalls = ended
      .filter((event) => event.type === "timeline.item" && event.item.type === "tool_call")
      .map((event) => (event.type === "timeline.item" && event.item.type === "tool_call" ? event.item.callId : ""));
    assert.deepEqual(failedCalls, ["call-bash"]);

    // Same guarantee on bridge crash via failRunningTools.
    projector.projectEvent(toolCall(4, "call-todo-2", "todo_write", '{"todos":[]}'));
    projector.projectEvent(toolCall(5, "call-read", "read", '{"file_path":"a.ts"}'));
    const crashFailed = projector.failRunningTools("bridge died");
    assert.deepEqual(
      crashFailed.map((event) => (event.type === "timeline.item" && event.item.type === "tool_call" ? event.item.callId : "")),
      ["call-read"],
    );
  });

  it("preserves the original tool cards and todo snapshots when replaying pruned history", () => {
    const history = [
      toolCall(1, "ok", "bash", '{"command":"pwd"}'),
      toolResult(2, "ok", "/repo"),
      toolCall(3, "bad", "read", '{"file_path":"missing.ts"}'),
      toolResult(4, "bad", "ENOENT", { isError: true }),
      toolCall(5, "todos", "todo_write", '{"todos":[]}'),
      toolResult(6, "todos", "Updated"),
      todoWrite(7, { todos: [{ content: "A", status: "in_progress" }] }),
      toolCall(8, "todos", "todo_write", '{"todos":[{"content":"A","status":"invalid"}]}'),
      toolResult(9, "todos", "invalid status", { isError: true }),
    ];
    const projector = new TimelineProjector("paseo-session");
    for (const event of history) projector.projectEvent(event);
    for (const [index, callId] of ["ok", "bad", "todos", "todos"].entries()) {
      const seq = [2, 4, 6, 9][index]!;
      const before = projector.latestToolCall(callId);
      const replacement = toolResult(10 + index, callId, "[pruned]", {
        isError: seq === 4 || seq === 9,
        surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
      });
      assert.deepEqual(projector.projectEvent(replacement), []);
      assert.deepEqual(projector.latestToolCall(callId), before);
    }
  });

  it("does not settle a new tool when a pruned result reuses its call ID", () => {
    const projector = new TimelineProjector("paseo-session");
    projector.projectEvent(toolCall(1, "same", "todo_write", '{"todos":[]}'));
    projector.projectEvent(toolResult(2, "same", "Updated"));
    projector.projectEvent(toolCall(3, "same", "bash", '{"command":"pwd"}'));
    const running = projector.latestToolCall("same");
    assert.ok(running);
    const replacement = toolResult(4, "same", "[pruned]", {
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
    });
    assert.deepEqual(projector.projectEvent(replacement), []);
    assert.deepEqual(projector.latestToolCall("same"), running);
    assert.equal(projector.projectEvent(toolResult(5, "same", "/repo")).length, 1);
  });

  it("ignores pruning after skipped history without suppressing the first live todo", () => {
    const projector = new TimelineProjector("paseo-session");
    const snapshot = { todos: [{ content: "Prior", status: "pending" }] };
    projector.seed([
      toolCall(1, "historic", "todo_write", JSON.stringify(snapshot)),
      todoWrite(2, snapshot),
      toolResult(3, "historic", "Updated"),
    ]);
    const replacement = toolResult(5, "historic", "[pruned]", {
      surfaceOp: { op: "replace", startSeq: 3, endSeq: 3 },
    });
    assert.deepEqual(projector.projectEvent(replacement), []);
    assert.equal(projector.latestToolCall("historic"), undefined);
    assert.equal(projector.projectEvent(todoWrite(6, snapshot)).length, 1);
  });

  it("projects todo/write from PTC run_code without affecting run_code tool cards", () => {
    const projector = new TimelineProjector("paseo-session");
    const [runStart] = projector.projectEvent(
      toolCall(1, "ptc-1", "run_code", '{"code":"await tools.todo_write(...)"}'),
    );
    assert.equal(timelineItem(runStart!).type, "tool_call");

    const [todoEvent] = projector.projectEvent(
      todoWrite(2, { todos: [{ content: "Inside PTC", status: "in_progress" }] }),
    );
    assert.equal(timelineItem(todoEvent!).type, "todo");

    const [runEnd] = projector.projectEvent(toolResult(3, "ptc-1", "done"));
    const item = timelineItem(runEnd!);
    assert.equal(item.type === "tool_call" ? item.status : undefined, "completed");
  });

  it("validates todo/write payloads, deduplicates identical snapshots, and preserves lastTodos across malformed events", () => {
    const projector = new TimelineProjector("paseo-session");
    const initialTodos = [
      { content: "Task A", status: "in_progress" },
      { content: "Task B", status: "pending" },
    ];
    assert.equal(projector.projectEvent(todoWrite(1, { todos: initialTodos })).length, 1);

    // Consecutive identical snapshot (after trimming) is skipped.
    assert.deepEqual(
      projector.projectEvent(
        todoWrite(2, {
          todos: [
            { content: " Task A ", status: "in_progress" },
            { content: "Task B", status: "pending" },
          ],
        }),
      ),
      [],
    );

    // Malformed snapshots are silently ignored without disturbing lastTodos.
    for (const badData of [
      {},
      { todos: "not-an-array" },
      { todos: [null] },
      { todos: [{ content: "   ", status: "pending" }] },
      { todos: [{ content: "Task A", status: "invalid" }] },
      {
        todos: [
          { content: "Dup", status: "pending" },
          { content: " Dup ", status: "completed" },
        ],
      },
    ]) {
      assert.deepEqual(projector.projectEvent(todoWrite(3, badData)), []);
    }
    // Re-emitting the previous valid snapshot still deduplicates, proving lastTodos stayed intact.
    assert.deepEqual(projector.projectEvent(todoWrite(4, { todos: initialTodos })), []);

    // Reordering or inserting emits with stable content ids.
    const [reordered] = projector.projectEvent(
      todoWrite(5, {
        todos: [
          { content: "Task X", status: "pending" },
          { content: "Task B", status: "pending" },
          { content: "Task A", status: "completed" },
        ],
      }),
    );
    assert.deepEqual(timelineItem(reordered!), {
      type: "todo",
      id: "todo:5",
      items: [
        { id: "Task X", text: "Task X", status: "pending", completed: false },
        { id: "Task B", text: "Task B", status: "pending", completed: false },
        { id: "Task A", text: "Task A", status: "completed", completed: true },
      ],
    });
  });

  it("keeps todos across turn boundaries, supports explicit clear, and leaves team/task separate", () => {
    const projector = new TimelineProjector("paseo-session");
    const snapshot = [{ content: "Task A", status: "in_progress" }];
    assert.equal(projector.projectEvent(todoWrite(1, { todos: snapshot })).length, 1);

    assert.deepEqual(
      projector.projectEvent({ type: "turn/start", seq: 2, time: 102, data: { turn: 2 } }),
      [],
    );
    assert.deepEqual(
      projector.projectEvent({ type: "turn/end", seq: 3, time: 103, data: { turn: 2, reason: { kind: "completed" } } }),
      [],
    );
    // Re-emitting the same snapshot after turn boundaries still deduplicates, proving lastTodos was not cleared.
    assert.deepEqual(projector.projectEvent(todoWrite(4, { todos: snapshot })), []);

    assert.deepEqual(
      projector.projectEvent({
        type: "team/task",
        seq: 5,
        time: 105,
        data: {
          version: 2,
          teamId: "root",
          task: {
            id: "task-1",
            revision: 1,
            subject: "Shared task",
            description: "Desc",
            status: "pending",
            blockedBy: [],
            writeScopes: [],
          },
        },
      }),
      [],
    );
    const [teamTool] = projector.projectEvent(
      toolCall(6, "team-1", "team_task_create", '{"subject":"Shared task"}'),
    );
    assert.equal(timelineItem(teamTool!).type, "tool_call");

    // Explicit clear emits empty list, and repeating empty list is deduplicated.
    const [cleared] = projector.projectEvent(todoWrite(7, { todos: [] }));
    assert.deepEqual(timelineItem(cleared!), { type: "todo", id: "todo:7", items: [] });
    assert.deepEqual(projector.projectEvent(todoWrite(8, { todos: [] })), []);
  });
});
