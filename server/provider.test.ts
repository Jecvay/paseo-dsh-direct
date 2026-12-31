import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import type { BridgeInitializeResult, BridgeMethods, BridgeNotifications, BridgeUsage, QuestionAnswer, QuestionItem } from "../shared/bridge-protocol.js";
import { BridgeRequestTimeoutError, SESSION_COMMAND_TIMEOUT_MS, type DshBridge, type SessionLaunch } from "./bridge-client.js";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import { PLUGIN_VERSION } from "./plugin-version.js";
import { createDshProvider, validateSessionConfig } from "./provider.js";
import { createFakeClock } from "../scripts/test-fake-clock.js";
import { versionLine, versionWarningMessage } from "./version-line.js";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Resolves to the plugin's own version so `matchVersionLine` reports "match" and no warning fires. */
const noVersionWarning = async (): Promise<string> => PLUGIN_VERSION;

class FakeBridge implements DshBridge {
  readonly executable = "dsh";
  /** Rows the next `session.list` returns (see the import list tests). */
  listedSessions: BridgeMethods["session.list"]["result"]["sessions"] = [];
  /** Historical events the next `session.open` returns. */
  openedEvents: BridgeMethods["session.open"]["result"]["events"] = [];
  /** Whole-session totals the next `session.open` returns. */
  openedUsage: BridgeUsage | undefined;
  /** Whether the profile advertises DSH's `/plan` command. */
  hasPlanCommand = true;
  /** Current Agent Teams state returned by `session.open`/`session.configure`. */
  teamMode = false;
  /** Simulate a bridge that declares teamMode but omits it from open/configure results. */
  omitTeamModeResult = false;
  readonly initialized: BridgeInitializeResult = {
    protocolVersion: 1,
    profile: "paseo",
    capabilities: { stream: true, approvals: true, questions: true, history: true, cancel: true },
    catalog: {
      models: [{ id: "deepseek/chat", provider: "deepseek", model: "chat", name: "DeepSeek Chat", providerName: "DeepSeek" }],
      presets: [{ id: "default", name: "Default" }],
      defaultModel: { provider: "deepseek", model: "chat" },
      defaultPreset: "default",
      permissionPresets: [
        { id: "read-only", name: "Read only" },
        { id: "workspace-write", name: "Workspace write" },
      ],
      defaultPermissionPreset: "read-only",
    },
  };
  readonly calls: Array<{ method: keyof BridgeMethods; params: unknown; timeoutMs?: number }> = [];
  canStop = true;
  /** When set, `session.steer` waits on it before returning, to exercise mid-request turn ends. */
  steerGate?: Promise<void>;
  /** When set, `session.prompt` waits on it before returning, to interleave native events. */
  promptGate?: Promise<void>;
  /** When set, `session.command` waits on it after `command/run` and before `command/done` and the result. */
  commandGate?: Promise<void>;
  /** When set, `session.cancel` waits on it before returning or failing. */
  cancelGate?: Promise<void>;
  /** Rejects `session.cancel` after its gate. */
  cancelFailure?: Error;
  /** Rejects `session.command` after the gate; by default no `command/done` event is emitted. */
  commandFailure?: Error;
  /** Whether a resolved `session.command` emits `command/done` before its result; rejections emit none. */
  emitCommandDone = true;
  /** Overrides the resolved `session.command` result; otherwise commands follow the default behavior. */
  commandResult?: BridgeMethods["session.command"]["result"];
  /** Overrides the slash command list when set. */
  commands?: BridgeMethods["session.commands"]["result"]["commands"];
  /** When set, `session.open` waits on it before returning, like a slow native open. */
  openGate?: Promise<void>;
  /** When set, `session.close` waits on it before returning, like a slow native teardown. */
  closeGate?: Promise<void>;
  /** Called when `session.close` starts waiting on `closeGate`. */
  closeEntered?: () => void;
  /** Close rejects the in-flight `session.close`, like the real bridge shutdown path. */
  closeRejectsPending = false;
  /** When set, `close()` waits on it, like the real shutdown/kill path. */
  bridgeCloseGate?: Promise<void>;
  /** Called when `close()` starts waiting on `bridgeCloseGate`. */
  bridgeCloseEntered?: () => void;
  /** Simulate a prompt RPC that fails after DSH already started a turn. */
  promptFailsAfterStart = false;
  closeCount = 0;
  private listeners = new Map<string, Set<(params: unknown) => void>>();
  private failureListeners = new Set<(error: Error) => void>();
  private terminalError: Error | undefined;
  private closeFailure: Error | undefined;

  constructor(
    private readonly failures: ReadonlySet<keyof BridgeMethods> = new Set(),
    private readonly closeInteractionSynchronously = false,
    private readonly completePromptSynchronously = true,
  ) {}

  async request<Name extends keyof BridgeMethods>(method: Name, params: BridgeMethods[Name]["params"], timeoutMs?: number): Promise<BridgeMethods[Name]["result"]> {
    this.calls.push({ method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    if (this.terminalError) throw this.terminalError;
    if (this.failures.has(method)) throw new Error(`${method} failed`);
    if (method === "session.can_stop_runtime") return { canStop: this.canStop } as BridgeMethods[Name]["result"];
    if (method === "session.cancel") {
      if (this.cancelGate) await this.cancelGate;
      if (this.cancelFailure) throw this.cancelFailure;
      return {} as BridgeMethods[Name]["result"];
    }
    if (method === "session.open" && this.openGate) await this.openGate;
    if (method === "session.close") {
      this.closeEntered?.();
      if (this.closeGate) await this.closeGate;
      if (this.closeFailure) throw this.closeFailure;
    }
    if (method === "session.open") {
      const open = params as BridgeMethods["session.open"]["params"];
      if (open.teamMode !== undefined && !this.initialized.capabilities.teamMode)
        throw new Error("Agent Teams are unavailable in this profile");
      if (typeof open.teamMode === "boolean") this.teamMode = open.teamMode;
      return {
        sessionId: open.sessionId ?? "native-new",
        cwd: open.cwd,
        model: open.model ?? this.initialized.catalog.defaultModel,
        preset: "default",
        permissionPreset: open.permissionPreset ?? "read-only",
        ...(this.initialized.capabilities.teamMode && !this.omitTeamModeResult
          ? { teamMode: this.teamMode }
          : {}),
        ...(this.openedUsage ? { usage: this.openedUsage } : {}),
        events: this.openedEvents,
      } as BridgeMethods[Name]["result"];
    }
    if (method === "session.configure") {
      const configure = params as BridgeMethods["session.configure"]["params"];
      if (configure.teamMode !== undefined && !this.initialized.capabilities.teamMode)
        throw new Error("Agent Teams are unavailable in this profile");
      if (typeof configure.teamMode === "boolean") this.teamMode = configure.teamMode;
      return {
        ...(this.initialized.capabilities.teamMode && !this.omitTeamModeResult
          ? { teamMode: this.teamMode }
          : {}),
      } as BridgeMethods[Name]["result"];
    }
    if (method === "interaction.respond" && this.closeInteractionSynchronously) {
      const response = params as BridgeMethods["interaction.respond"]["params"];
      this.notify("interaction.closed", {
        sessionId: "native-new",
        requestId: response.requestId,
      });
    }
    if (method === "session.prompt") {
      if (this.promptFailsAfterStart) {
        this.notify("session.event", {
          sessionId: "native-new",
          event: { type: "turn/start", seq: 90, time: 1_700_000_000_000, data: { turn: 1 } },
          images: [],
        });
        throw new Error("prompt failed");
      }
      if (this.promptGate) await this.promptGate;
      if (this.terminalError) throw this.terminalError;
      this.notify("session.status", { sessionId: "native-new", status: "running" });
      if (this.completePromptSynchronously) {
        this.notify("session.status", { sessionId: "native-new", status: "idle" });
      }
      return { messageId: "user-1" } as BridgeMethods[Name]["result"];
    }
    if (method === "session.steer") {
      if (this.steerGate) await this.steerGate;
      if (this.terminalError) throw this.terminalError;
      return { messageId: "native-steer" } as BridgeMethods[Name]["result"];
    }
    if (method === "session.list") return { sessions: this.listedSessions } as BridgeMethods[Name]["result"];
    if (method === "session.commands") {
      if (this.commands) return { commands: this.commands } as BridgeMethods[Name]["result"];
      return {
        commands: [
          { name: "compact", description: "Compact history", kind: "command" },
          ...(this.hasPlanCommand
            ? [{ name: "plan", description: "Enter or leave plan mode", kind: "command" as const }]
            : []),
          { name: "review", description: "Review code", kind: "skill" },
        ],
      } as BridgeMethods[Name]["result"];
    }
    if (method === "session.command") {
      const command = params as BridgeMethods["session.command"]["params"];
      this.notify("session.event", {
        sessionId: "native-new",
        event: { type: "command/run", seq: 10, time: 1, data: { commandId: "c1", name: command.name, args: "" } },
        images: [],
      });
      if (this.commandGate) await this.commandGate;
      if (this.terminalError) throw this.terminalError;
      if (this.commandFailure) {
        throw this.commandFailure;
      }
      if (this.commandResult) {
        if (this.emitCommandDone) {
          this.notify("session.event", {
            sessionId: "native-new",
            event: {
              type: "command/done",
              seq: 11,
              time: 2,
              data: {
                commandId: "c1",
                kind: this.commandResult.kind,
                ...(this.commandResult.text ? { text: this.commandResult.text } : {}),
              },
            },
            images: [],
          });
        }
        return this.commandResult as BridgeMethods[Name]["result"];
      }
      if (this.emitCommandDone) {
        this.notify("session.event", {
          sessionId: "native-new",
          event: { type: "command/done", seq: 11, time: 2, data: { commandId: "c1", kind: "success", text: "Compacted 3 history items." } },
          images: [],
        });
      }
      if (command.name === "plan") {
        this.notify("session.event", {
          sessionId: "native-new",
          event: { type: "plan/mode", seq: 12, time: 2, data: { active: command.arguments !== "off" } },
          images: [],
        });
        return { kind: "success", text: "Plan mode on.", running: false } as BridgeMethods[Name]["result"];
      }
      if (command.name === "goal") {
        this.notify("session.status", { sessionId: "native-new", status: "running" });
        return { kind: "success", text: "Goal set.", running: true } as BridgeMethods[Name]["result"];
      }
      return { kind: "success", text: "Compacted 3 history items.", running: false } as BridgeMethods[Name]["result"];
    }
    return {} as BridgeMethods[Name]["result"];
  }

  on<Name extends keyof BridgeNotifications>(method: Name, listener: (params: BridgeNotifications[Name]) => void): () => void {
    const listeners = this.listeners.get(method) ?? new Set();
    listeners.add(listener as (params: unknown) => void);
    this.listeners.set(method, listeners);
    return () => listeners.delete(listener as (params: unknown) => void);
  }

  onFailure(listener: (error: Error) => void): () => void {
    this.failureListeners.add(listener);
    return () => this.failureListeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    if (this.closeRejectsPending) {
      this.closeFailure = new Error("bridge exited before session.close");
      this.fail(this.closeFailure);
    }
    this.bridgeCloseEntered?.();
    if (this.bridgeCloseGate) await this.bridgeCloseGate;
  }

  fail(error: Error): void {
    if (this.terminalError) return;
    this.terminalError = error;
    for (const listener of this.failureListeners) listener(error);
  }

  notify<Name extends keyof BridgeNotifications>(method: Name, params: BridgeNotifications[Name]): void {
    for (const listener of this.listeners.get(method) ?? []) listener(params);
  }
}

describe("dsh provider", () => {
  it("advertises DSH commands and skills, runs commands and sends skills as prompts", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    assert.ok(connection.capabilities.includes("prompt.command"));
    const listed = events.find((event) => event.type === "session.commands");
    assert.deepEqual(listed?.type === "session.commands" && listed.commands.map((command) => command.name), ["compact", "plan", "review"]);

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-c", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    await tick();
    assert.equal(
      bridge.calls.find((call) => call.method === "session.command")?.timeoutMs,
      SESSION_COMMAND_TIMEOUT_MS,
    );
    assert.ok(events.some((event) =>
      event.type === "timeline.item" && event.item.type === "user_message" &&
      event.item.text === "/compact" && event.item.clientMessageId === "client-c"));
    assert.ok(events.some((event) =>
      event.type === "timeline.item" && event.item.type === "notification" &&
      event.item.message === "Compacted 3 history items."));
    assert.ok(events.some((event) =>
      event.type === "session.prompt_result" && event.clientMessageId === "client-c" && event.result.type === "completed"));

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-s", delivery: "auto", input: { type: "command", name: "review", arguments: "src/a.ts" } },
    });
    await tick();
    await tick();
    assert.deepEqual(
      bridge.calls.filter((call) => call.method === "session.prompt").map((call) => call.params),
      [{ sessionId: "native-new", content: [{ type: "text", text: "/review src/a.ts" }] }],
    );
    await connection.close();
  });

  it("acknowledges a long command after the grace window, frees the lane, and settles one synthetic turn", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge, [
      "prompt.message",
      "prompt.command",
      "prompt.steer",
      "session.metrics",
      "session.can_stop_runtime",
    ]);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-long", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    assert.equal(events.some((event) => event.type === "session.prompt_result"), false);

    t.mock.timers.tick(2_000);
    await flushTicks();
    const result = events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "client-long");
    assert.deepEqual(result?.type === "session.prompt_result" ? result.result : undefined, {
      type: "turn",
      turnId: "dsh-command-client-long",
    });
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => `${event.turnId}:${event.state}`),
      ["dsh-command-client-long:started"],
    );
    // Maintenance keeps the public agent status idle; that alone must not end the turn.
    bridge.notify("session.status", { sessionId: "native-new", status: "idle" });
    await flushTicks();
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => `${event.turnId}:${event.state}`),
      ["dsh-command-client-long:started"],
    );

    // New prompts, steers and runtime reclaim stay blocked while the synthetic turn is active.
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-next", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "next" }] } },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-steer", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "steer" }] } },
    });
    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-long", sessionId: "paseo-1" });
    await flushTicks();
    const promptResults = events.filter(
      (event): event is Extract<ProviderEvent, { type: "session.prompt_result" }> => event.type === "session.prompt_result",
    );
    assert.deepEqual(
      promptResults.map((event) => [event.clientMessageId, event.result]),
      [
        ["client-long", { type: "turn", turnId: "dsh-command-client-long" }],
        ["client-next", { type: "failed", error: { message: "A DSH turn is already running" } }],
        ["client-steer", { type: "failed", error: { message: "Wait for the running DSH command to finish" } }],
      ],
    );
    assert.equal(bridge.calls.some((call) => call.method === "session.prompt" || call.method === "session.steer"), false);
    const safety = events.find((event) => event.type === "session.can_stop_runtime");
    assert.equal(safety?.type === "session.can_stop_runtime" && safety.canStop, false);

    bridge.commands = [
      { name: "compact", description: "Compact history", kind: "command" },
      { name: "new", description: "New command", kind: "command" },
    ];
    gate.resolve();
    await flushTicks(4);
    const turns = events.filter((event) => event.type === "session.turn");
    assert.deepEqual(turns.map((event) => `${event.turnId}:${event.state}`), [
      "dsh-command-client-long:started",
      "dsh-command-client-long:completed",
    ]);
    const completed = turns[1];
    assert.equal(completed?.type === "session.turn" && completed.metrics, undefined);
    assert.equal(
      events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "client-long").length,
      1,
    );
    assert.equal(events.some((event) => event.type === "session.metrics"), false);
    const refreshed = events.filter((event) => event.type === "session.commands").at(-1);
    assert.deepEqual(
      refreshed?.type === "session.commands" && refreshed.commands.map((command) => command.name),
      ["compact", "new"],
    );
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-after-long", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "after" }] } },
    });
    await flushTicks();
    assert.ok(bridge.calls.some((call) => call.method === "session.prompt"));
    await connection.close();
  });

  it("settles an error command result after acknowledgment as a completed synthetic turn", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    bridge.commandResult = { kind: "error", text: "Compaction could not produce a useful summary.", running: false };
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-error", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    gate.resolve();
    await flushTicks(4);

    const promptResults = events.filter((event) => event.type === "session.prompt_result");
    assert.deepEqual(
      promptResults.map((event) => event.type === "session.prompt_result" ? event.result : undefined),
      [{ type: "turn", turnId: "dsh-command-client-error" }],
    );
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    assert.ok(events.some((event) =>
      event.type === "timeline.item" && event.item.type === "notification" &&
      event.item.level === "error" && event.item.message === "Compaction could not produce a useful summary."));
    await connection.close();
  });

  it("settles a timed-out command after acknowledgment even when the cancel request fails", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge(new Set(["session.cancel"]));
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    bridge.commandFailure = new BridgeRequestTimeoutError("session.command");
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-timeout", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    bridge.commands = [{ name: "compact", description: "Compact history", kind: "command" }];
    gate.resolve();
    await flushTicks(4);

    const promptResults = events.filter((event) => event.type === "session.prompt_result");
    assert.deepEqual(
      promptResults.map((event) => event.type === "session.prompt_result" ? event.result : undefined),
      [{ type: "turn", turnId: "dsh-command-client-timeout" }],
    );
    const turns = events.filter((event) => event.type === "session.turn");
    assert.deepEqual(turns.map((event) => event.state), ["started", "failed"]);
    assert.deepEqual(
      turns[1]?.type === "session.turn" ? turns[1].error : undefined,
      { message: "DSH bridge request timed out: session.command" },
    );
    assert.ok(bridge.calls.some((call) =>
      // The provider's bounded 5-second best-effort cancel request.
      call.method === "session.cancel" && call.timeoutMs === 5_000));
    const refreshed = events.filter((event) => event.type === "session.commands").at(-1);
    assert.deepEqual(
      refreshed?.type === "session.commands" && refreshed.commands.map((command) => command.name),
      ["compact"],
    );
    await connection.close();
  });

  it("settles a canceled command immediately after acknowledgment and ignores its late result", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-cancel", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    await connection.send({ type: "session.interrupt", requestId: "int-after", sessionId: "paseo-1" });
    await flushTicks();

    const oldTurn = "dsh-command-client-cancel";
    assert.deepEqual(
      events
        .filter((event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
          event.type === "session.turn" && event.turnId === oldTurn)
        .map((event) => event.state),
      ["started", "canceled"],
    );
    assert.ok(events.some((event) => event.type === "request.completed" && event.requestId === "int-after"));

    // Canceling the synthetic turn releases the session for the next prompt right away.
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-next-after-cancel", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "next" }] } },
    });
    await flushTicks();
    assert.ok(bridge.calls.some((call) => call.method === "session.prompt"));
    assert.ok(events.some((event) =>
      event.type === "session.prompt_result" && event.clientMessageId === "client-next-after-cancel" &&
      event.result.type === "turn"));

    gate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events
        .filter((event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
          event.type === "session.turn" && event.turnId === oldTurn)
        .map((event) => event.state),
      ["started", "canceled"],
    );
    assert.equal(
      events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "client-cancel").length,
      1,
    );
    await connection.close();
  });

  it("keeps the pre-ack failure path and clears cancellation before the next command", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const firstGate = deferred<void>();
    bridge.commandGate = firstGate.promise;
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-before", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    await connection.send({ type: "session.interrupt", requestId: "int-before", sessionId: "paseo-1" });
    await flushTicks();
    bridge.commandFailure = new Error("aborted");
    firstGate.resolve();
    await flushTicks(4);

    const beforeResults = events.filter((event) => event.type === "session.prompt_result");
    assert.deepEqual(
      beforeResults.map((event) => event.type === "session.prompt_result" ? [event.clientMessageId, event.result] : []),
      [["client-before", { type: "failed", error: { message: "aborted" } }]],
    );
    assert.equal(events.some((event) => event.type === "session.turn"), false);
    t.mock.timers.tick(2_000);
    await flushTicks();
    assert.equal(events.some((event) => event.type === "session.turn"), false);

    const secondGate = deferred<void>();
    bridge.commandGate = secondGate.promise;
    bridge.commandFailure = undefined;
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-after", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    assert.ok(events.some((event) =>
      event.type === "session.prompt_result" && event.clientMessageId === "client-after" &&
      event.result.type === "turn" && event.result.turnId === "dsh-command-client-after"));
    secondGate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    await connection.close();
  });

  it("keeps a command-woken real DSH turn active and measures elapsed from DSH turn events", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge, ["prompt.message", "prompt.command", "session.metrics"]);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-wake", delivery: "auto", input: { type: "command", name: "goal", arguments: "ship it" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );
    gate.resolve();
    await flushTicks();
    // The goal command woke the agent but has not ended yet.
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 30, time: 1_700_000_000, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 1000, cachedInputTokens: 1000, cacheWriteTokens: 0, outputTokens: 100 },
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 31, time: 1_700_000_006, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    await flushTicks();

    const turns = events.filter((event) => event.type === "session.turn");
    assert.deepEqual(turns.map((event) => event.state), ["started", "completed"]);
    const completed = turns[1];
    assert.equal(
      completed?.type === "session.turn" && completed.metrics?.find((metric) => metric.label === "Elapsed")?.value,
      "6.0s",
    );
    const sessionMetrics = events.filter((event) => event.type === "session.metrics").at(-1);
    assert.deepEqual(
      sessionMetrics?.type === "session.metrics" && sessionMetrics.metrics.find((metric) => metric.label === "Turns"),
      { label: "Turns", value: "1" },
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  it("settles a deferred real turn after the grace acknowledgment without duplicating turns", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge, ["prompt.message", "prompt.command", "session.metrics"]);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-deferred", delivery: "auto", input: { type: "command", name: "goal", arguments: "later" } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 30, time: 1_700_000_000, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 31, time: 1_700_000_004, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    assert.equal(events.some((event) => event.type === "session.prompt_result"), false);
    assert.equal(events.some((event) => event.type === "session.turn"), false);

    t.mock.timers.tick(2_000);
    await flushTicks();
    const turns = events.filter((event) => event.type === "session.turn");
    assert.deepEqual(turns.map((event) => event.state), ["started", "completed"]);
    const completed = turns[1];
    assert.equal(
      completed?.type === "session.turn" && completed.metrics?.find((metric) => metric.label === "Elapsed")?.value,
      "4.0s",
    );
    gate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  it("closes a session with a synthetic command turn active without a late duplicate", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-close", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    await connection.send({ type: "session.close", requestId: "close-1", sessionId: "paseo-1" });
    await flushTicks();
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "canceled"],
    );
    assert.ok(events.some((event) => event.type === "session.closed"));
    gate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "canceled"],
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  it("fails a pending command before and after acknowledgment without duplicate terminals", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const beforeBridge = new FakeBridge();
    const beforeGate = deferred<void>();
    beforeBridge.commandGate = beforeGate.promise;
    const before = await openSession(beforeBridge);
    await before.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-fail-before", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    beforeBridge.fail(new Error("before bridge died"));
    await flushTicks();
    beforeGate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      before.events.filter((event) => event.type === "session.prompt_result").map((event) =>
        event.type === "session.prompt_result" ? event.result : undefined),
      [{ type: "failed", error: { message: "before bridge died" } }],
    );
    assert.equal(before.events.some((event) => event.type === "session.turn"), false);
    t.mock.timers.tick(2_000);
    await flushTicks();
    assert.equal(before.events.some((event) => event.type === "session.turn"), false);
    await before.connection.close();

    const afterBridge = new FakeBridge();
    const afterGate = deferred<void>();
    afterBridge.commandGate = afterGate.promise;
    const after = await openSession(afterBridge);
    await after.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-fail-after", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    afterBridge.fail(new Error("after bridge died"));
    await flushTicks();
    assert.deepEqual(
      after.events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "failed"],
    );
    afterGate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      after.events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "failed"],
    );
    assert.equal(after.events.filter((event) => event.type === "session.prompt_result").length, 1);
    await after.connection.close();
  });

  it("closes a session with a pending command before acknowledgment without starting a turn", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-close-before", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    await connection.send({ type: "session.close", requestId: "close-before", sessionId: "paseo-1" });
    await flushTicks();
    assert.ok(events.some((event) => event.type === "session.closed"));
    assert.ok(events.some((event) => event.type === "request.completed" && event.requestId === "close-before"));
    t.mock.timers.tick(2_000);
    await flushTicks();
    assert.equal(events.some((event) => event.type === "session.turn"), false);

    bridge.commandFailure = new Error("bridge exited before session.close");
    gate.resolve();
    await flushTicks(4);
    assert.equal(events.some((event) => event.type === "session.turn"), false);
    assert.deepEqual(
      events.filter((event) => event.type === "session.prompt_result").map((event) =>
        event.type === "session.prompt_result" ? event.result : undefined),
      [{ type: "failed", error: { message: "bridge exited before session.close" } }],
    );
    await connection.close();
  });

  it("keeps the command turn active when the cancel request fails", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge(new Set(["session.cancel"]));
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-cancel-failed", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    await connection.send({ type: "session.interrupt", requestId: "int-fail", sessionId: "paseo-1" });
    await flushTicks();

    assert.ok(events.some((event) => event.type === "request.failed" && event.requestId === "int-fail"));
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );
    gate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  it("acknowledges a pending command while a cancel request is in flight and later fails", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const commandGate = deferred<void>();
    const cancelGate = deferred<void>();
    bridge.commandGate = commandGate.promise;
    bridge.cancelGate = cancelGate.promise;
    bridge.cancelFailure = new Error("cancel failed");
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-cancel-race", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    await connection.send({ type: "session.interrupt", requestId: "int-race", sessionId: "paseo-1" });
    await connection.send({ type: "session.interrupt", requestId: "int-repeat", sessionId: "paseo-1" });
    await tick();
    assert.equal(bridge.calls.filter(call => call.method === "session.cancel").length, 1);
    t.mock.timers.tick(2_000);
    await flushTicks();
    assert.ok(events.some((event) =>
      event.type === "session.prompt_result" && event.clientMessageId === "client-cancel-race" &&
      event.result.type === "turn"));
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );

    cancelGate.resolve();
    await flushTicks();
    assert.ok(events.some((event) => event.type === "request.failed" && event.requestId === "int-race"));
    assert.ok(events.some((event) => event.type === "request.failed" && event.requestId === "int-repeat"));
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );
    commandGate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  for (const failure of [false, true]) {
    it(`isolates a late cancel ${failure ? "failure" : "success"} from the next command`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const bridge = new FakeBridge();
      const { connection, events } = await openSession(bridge);
      const sessionId = "paseo-1";
      const start = async (clientMessageId: string, gate: Promise<void>) => {
        bridge.commandGate = gate;
        await connection.send({
          type: "session.prompt", sessionId,
          prompt: { clientMessageId, delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
        });
        await tick();
      };
      const cancel = async (requestId: string, gate: Promise<void>) => {
        bridge.cancelGate = gate;
        await connection.send({ type: "session.interrupt", requestId, sessionId });
        await flushTicks();
      };
      const states = () => events.flatMap(event =>
        event.type === "session.turn" && event.turnId === "dsh-command-second" ? [event.state] : []);

      const first = deferred<void>();
      const firstCancel = deferred<void>();
      await start("first", first.promise);
      t.mock.timers.tick(2_000);
      await flushTicks();
      await cancel("stop-first", firstCancel.promise);
      first.resolve();
      await flushTicks(4);

      const second = deferred<void>();
      const secondCancel = deferred<void>();
      await start("second", second.promise);
      if (failure) await cancel("stop-second", secondCancel.promise);
      t.mock.timers.tick(2_000);
      await flushTicks();
      if (failure) firstCancel.reject(new Error("first cancel failed"));
      else firstCancel.resolve();
      await flushTicks();
      const response = failure ? "request.failed" : "request.completed";
      assert.ok(events.some(event => event.type === response && event.requestId === "stop-first"));
      assert.deepEqual(states(), ["started"]);

      second.resolve();
      await flushTicks(4);
      const expected = ["started", failure ? "canceled" : "completed"];
      assert.deepEqual(states(), expected);
      secondCancel.resolve();
      await flushTicks();
      assert.deepEqual(states(), expected);
      await connection.close();
    });
  }

  for (const delay of [1_000, 2_000]) {
    it(`preserves a real turn when its command rejects after ${delay} ms`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const bridge = new FakeBridge();
      const gate = deferred<void>();
      bridge.commandGate = gate.promise;
      bridge.commandFailure = new Error("command handler failed");
      const { connection, events } = await openSession(bridge, ["prompt.message", "prompt.command", "session.metrics"]);
      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-1",
        prompt: { clientMessageId: "client-real-error", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
      });
      await tick();
      t.mock.timers.tick(delay);
      await flushTicks();
      bridge.notify("session.event", {
        sessionId: "native-new",
        event: { type: "turn/start", seq: 30, time: 1_700_000_000, data: { turn: 1 } },
        images: [],
      });
      gate.resolve();
      await flushTicks(4);
      assert.deepEqual(
        events.filter((event) => event.type === "session.turn").map((event) => event.state),
        ["started"],
      );
      bridge.notify("session.event", {
        sessionId: "native-new",
        event: { type: "turn/end", seq: 31, time: 1_700_000_003, data: { turn: 1, reason: { kind: "completed" } } },
        images: [],
      });
      await flushTicks();
      const turns = events.filter((event) => event.type === "session.turn");
      assert.deepEqual(turns.map((event) => event.state), ["started", "completed"]);
      const completed = turns[1];
      assert.equal(
        completed?.type === "session.turn" && completed.metrics?.find((metric) => metric.label === "Elapsed")?.value,
        "3.0s",
      );
      assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
      await connection.close();
    });
  }

  it("keeps an acknowledged command turn open when command/done arrives before the RPC", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    bridge.emitCommandDone = false;
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-done-early", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    t.mock.timers.tick(2_000);
    await flushTicks();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "command/done", seq: 11, time: 2, data: { commandId: "c1", kind: "success", text: "Compacted 3 history items." } },
      images: [],
    });
    await flushTicks();
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );
    assert.ok(events.some((event) =>
      event.type === "timeline.item" && event.item.type === "notification" &&
      event.item.message === "Compacted 3 history items."));
    gate.resolve();
    await flushTicks(4);
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  it("reports a command as a turn when DSH started a turn before the RPC returned", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const bridge = new FakeBridge();
    const gate = deferred<void>();
    bridge.commandGate = gate.promise;
    bridge.commandResult = { kind: "success", text: "Started.", running: false };
    const { connection, events } = await openSession(bridge, ["prompt.message", "prompt.command", "session.metrics"]);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-woke-early", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 30, time: 1_700_000_000, data: { turn: 1 } },
      images: [],
    });
    gate.resolve();
    await flushTicks(4);

    const result = events.find((event) =>
      event.type === "session.prompt_result" && event.clientMessageId === "client-woke-early");
    assert.deepEqual(result?.type === "session.prompt_result" ? result.result : undefined, {
      type: "turn",
      turnId: "dsh-command-client-woke-early",
    });
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started"],
    );
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 31, time: 1_700_000_002, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    await flushTicks();
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    assert.equal(events.filter((event) => event.type === "session.prompt_result").length, 1);
    await connection.close();
  });

  it("releases the dispatch when session.command throws synchronously", async () => {
    const bridge = new FakeBridge();
    const throwing = Object.create(bridge) as FakeBridge;
    const original = bridge.request.bind(bridge);
    Object.defineProperty(throwing, "request", {
      value: (method: keyof BridgeMethods, params: never, timeoutMs?: number) => {
        if (method === "session.command") throw new Error("sync command failure");
        return original(method, params, timeoutMs);
      },
    });
    const { connection, events } = await openSession(throwing);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-sync", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    });
    await tick();
    assert.deepEqual(
      events.filter((event) => event.type === "session.prompt_result").map((event) =>
        event.type === "session.prompt_result" ? event.result : undefined),
      [{ type: "failed", error: { message: "sync command failure" } }],
    );
    assert.equal(events.some((event) => event.type === "session.turn"), false);

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-after-sync", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "next" }] } },
    });
    await flushTicks();
    assert.ok(bridge.calls.some((call) => call.method === "session.prompt"));
    await connection.close();
  });

  it("lets a failed session open again with a fresh bridge and answer the safety query", async () => {
    const { provider, sessionBridges } = createSessionBridgeProvider();
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "session.can_stop_runtime"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const open = {
      type: "session.open" as const,
      requestId: "open-1",
      sessionId: "paseo-1",
      history: "skip" as const,
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    };
    await connection.send(open);
    await tick();
    assert.equal(sessionBridges.length, 1);
    const first = sessionBridges[0];
    first.fail(new Error("bridge went away"));
    await tick();
    await tick();
    assert.equal(first.closeCount, 1);

    await connection.send({
      type: "session.can_stop_runtime",
      requestId: "stop-1",
      sessionId: "paseo-1",
    });
    await tick();
    assert.equal(
      events.find((event) => event.type === "session.can_stop_runtime")?.canStop,
      true,
    );
    assert.equal(
      first.calls.filter((call) => call.method === "session.can_stop_runtime").length,
      0,
    );

    await connection.send({ ...open, requestId: "open-2" });
    await tick();
    await tick();
    assert.equal(events.filter((event) => event.type === "session.opened").length, 2);
    assert.equal(sessionBridges.length, 2);
    assert.ok(sessionBridges[1].calls.some((call) => call.method === "session.open"));
    assert.equal(first.closeCount, 1);
    await connection.close();
  });

  it("closes a failed session without messaging its dead bridge", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    bridge.fail(new Error("bridge went away"));
    await tick();
    await tick();
    const nativeCloses = bridge.calls.filter((call) => call.method === "session.close").length;

    await connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-1",
    });
    await tick();
    await tick();

    assert.equal(bridge.calls.filter((call) => call.method === "session.close").length, nativeCloses);
    assert.equal(bridge.closeCount, 1);
    assert.ok(events.some((event) => event.type === "session.closed"));
    assert.ok(events.some((event) => event.type === "request.completed" && event.requestId === "close-1"));
    await connection.close();
  });

  it("keeps a replacement session when the previous close finishes late", async () => {
    const { provider, sessionBridges } = createSessionBridgeProvider();
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const open = {
      type: "session.open" as const,
      requestId: "open-1",
      sessionId: "paseo-1",
      history: "skip" as const,
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    };
    await connection.send(open);
    await tick();
    assert.equal(sessionBridges.length, 1);

    const first = sessionBridges[0];
    const closeGate = deferred<void>();
    const closeEntered = deferred<void>();
    const bridgeCloseGate = deferred<void>();
    const bridgeCloseEntered = deferred<void>();
    first.closeGate = closeGate.promise;
    first.closeEntered = () => closeEntered.resolve();
    first.closeRejectsPending = true;
    first.bridgeCloseGate = bridgeCloseGate.promise;
    first.bridgeCloseEntered = () => bridgeCloseEntered.resolve();
    await connection.send({ type: "session.close", requestId: "close-1", sessionId: "paseo-1" });
    await closeEntered.promise;
    assert.equal(sessionBridges.length, 1);

    // Let the native close settle first, then park the old session in bridge.close().
    closeGate.resolve();
    await bridgeCloseEntered.promise;
    assert.equal(sessionBridges.length, 1);

    // The replacement registers while the old bridge close is still awaiting.
    await connection.send({ ...open, requestId: "open-2" });
    await tick();
    assert.equal(sessionBridges.length, 1);
    bridgeCloseGate.resolve();
    await tick();
    await tick();
    assert.equal(sessionBridges.length, 2);
    const second = sessionBridges[1];

    assert.equal(first.closeCount, 1);
    assert.equal(second.closeCount, 0);
    assert.ok(events.some((event) => event.type === "request.completed" && event.requestId === "close-1"));
    assert.equal(events.some((event) => event.type === "session.closed" && event.sessionId === "paseo-1"), false);
    assert.equal(
      events.some((event) => event.type === "request.failed" && (event.requestId === "close-1" || event.requestId === "open-2")),
      false,
    );

    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "client-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "still here" }] },
      },
    });
    await tick();
    assert.ok(second.calls.some((call) => call.method === "session.prompt"));
    await connection.close();
  });

  it("closes the losing bridge when two opens race for one id", async () => {
    const discovery = new FakeBridge();
    const first = new FakeBridge();
    const second = new FakeBridge();
    const firstOpenGate = deferred<void>();
    first.openGate = firstOpenGate.promise;
    const bridges = [first, second];
    const provider = createDshProvider({
      createBridge: async (launch) => {
        if (!launch) return discovery;
        return bridges.shift()!;
      },
      detectDshVersion: noVersionWarning,
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const open = {
      type: "session.open" as const,
      requestId: "open-1",
      sessionId: "paseo-1",
      history: "skip" as const,
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    };
    await connection.send(open);
    await tick();
    await connection.send({ ...open, requestId: "open-2" });
    await tick();
    await tick();
    firstOpenGate.resolve();
    await tick();
    await tick();

    assert.equal(events.filter((event) => event.type === "session.opened").length, 1);
    assert.ok(events.some((event) => event.type === "request.failed" && event.requestId === "open-1"));
    assert.equal(first.closeCount, 1);
    assert.equal(second.closeCount, 0);
    await connection.close();
    assert.equal(second.closeCount, 1);
  });

  it("forwards the import list window to the bridge and maps the rows", async () => {
    const bridge = new FakeBridge();
    bridge.listedSessions = [
      { id: "n-1", createdAt: 5, cwd: "/repo", title: "Fix the bug", agentPreset: "standard" },
      { id: "n-2", createdAt: 4, cwd: "/repo" },
    ];
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({ type: "sessions", requestId: "list-1", cwd: "/repo", query: " bug ", limit: 1 });
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.list")?.params, {
      cwd: "/repo",
      query: "bug",
      limit: 1,
    });
    const listed = events.find((event) => event.type === "sessions");
    assert.deepEqual(listed?.type === "sessions" ? listed.sessions : undefined, [
      {
        persistence: { version: 1, data: { dshSessionId: "n-1" } },
        cwd: "/repo",
        title: "Fix the bug",
        description: "preset: standard",
        updatedAt: new Date(5_000).toISOString(),
      },
    ]);
    await connection.close();
  });

  it("reports a command that wakes the agent as a turn and tracks DSH-initiated turns", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-g", delivery: "auto", input: { type: "command", name: "goal", arguments: "ship it" } },
    });
    await tick();
    await tick();
    const result = events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "client-g");
    assert.deepEqual(result?.type === "session.prompt_result" && result.result, { type: "turn", turnId: "dsh-command-client-g" });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 18, time: 3, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    // DSH drains the goal continuation without going idle.
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 19, time: 3, data: { turn: 2 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 20, time: 3, data: { turn: 2, reason: { kind: "completed" } } },
      images: [],
    });
    const turns = events.flatMap((event) => (event.type === "session.turn" ? [`${event.turnId.replace(/-[0-9a-f-]{36}$/u, "")}:${event.state}`] : []));
    assert.deepEqual(turns, [
      "dsh-command-client-g:started",
      "dsh-command-client-g:completed",
      "dsh-auto:started",
      "dsh-auto:completed",
    ]);
    await connection.close();
  });

  it("forwards the steer client id and correlates the resulting native user message", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-start", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "start" }] } },
    });
    await tick();
    await tick();
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-steer", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "steer text" }] } },
    });
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.steer")?.params, {
      sessionId: "native-new",
      content: [{ type: "text", text: "steer text" }],
      clientMessageId: "client-steer",
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "user/message", seq: 60, time: 6, data: { id: "native-steer", source: { kind: "user" }, content: [{ type: "text", text: "steer text" }] } },
      images: [],
      clientMessageId: "client-steer",
    });
    const steered = events
      .filter((event) => event.type === "timeline.item" && event.item.type === "user_message")
      .map((event) => (event.type === "timeline.item" ? event.item : undefined))
      .find((item) => item && item.type === "user_message" && item.text === "steer text");
    assert.deepEqual(steered, { type: "user_message", id: "native-steer", messageId: "native-steer", clientMessageId: "client-steer", text: "steer text" });
    await connection.close();
  });

  it("names the turn captured before the steer request even if it ends mid-request", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-start", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "start" }] } },
    });
    await tick();
    await tick();
    const started = events.find((event) => event.type === "session.turn" && event.state === "started");
    const activeTurn = started?.type === "session.turn" ? started.turnId : undefined;
    assert.ok(activeTurn);

    const gate = deferred<void>();
    bridge.steerGate = gate.promise;
    const steering = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-steer", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "steer text" }] } },
    });
    await tick();
    // The turn ends while the steer request is still in flight.
    bridge.notify("session.status", { sessionId: "native-new", status: "idle" });
    gate.resolve();
    await steering;
    await tick();
    const result = events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "client-steer");
    assert.deepEqual(result?.type === "session.prompt_result" ? result.result : undefined, { type: "steer", turnId: activeTurn });
    await connection.close();
  });

  it("exposes DSH plan mode as a toggle that runs /plan and follows plan/mode events", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    const planSetting = () => {
      const config = events.filter((event) => event.type === "session.config").at(-1);
      return config?.type === "session.config"
        ? config.config.settings?.find((setting) => setting.id === "planMode")
        : undefined;
    };
    assert.equal(planSetting()?.value, false);
    await connection.send({
      type: "session.configure",
      requestId: "cfg-plan",
      sessionId: "paseo-1",
      changes: { settings: { planMode: true } },
    });
    await tick();
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.command")?.params, {
      sessionId: "native-new",
      name: "plan",
      arguments: "",
    });
    assert.equal(
      bridge.calls.find((call) => call.method === "session.command")?.timeoutMs,
      undefined,
    );
    assert.equal(planSetting()?.value, true);
    // Approving a plan exits plan mode on the DSH side.
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "plan/mode", seq: 40, time: 5, data: { active: false } },
      images: [],
    });
    assert.equal(planSetting()?.value, false);
    await connection.close();
  });

  it("applies explicit Agent Teams settings before the host default and omits an unset default", async () => {
    const cases: Array<{
      defaultEnabled: boolean | undefined;
      settings: { teamMode?: boolean };
      expected: boolean | undefined;
    }> = [
      { defaultEnabled: false, settings: { teamMode: true }, expected: true },
      { defaultEnabled: true, settings: { teamMode: false }, expected: false },
      { defaultEnabled: true, settings: {}, expected: true },
      { defaultEnabled: false, settings: {}, expected: false },
      { defaultEnabled: undefined, settings: {}, expected: undefined },
    ];
    for (const item of cases) {
      const bridge = new FakeBridge();
      bridge.initialized.capabilities.teamMode = true;
      const provider = createDshProvider({
        createBridge: async () => bridge,
        detectDshVersion: noVersionWarning,
        configured: () => (item.defaultEnabled === undefined ? {} : { agentTeamsDefault: item.defaultEnabled }),
      });
      const connection = await provider.connect({ versions: [1], capabilities: ["session.configure"] });
      connection.onEvent(() => {});
      await connection.send({
        type: "session.open",
        requestId: "open-case",
        sessionId: "paseo-case",
        config: { cwd: "/repo", env: {}, persist: false, mcpServers: {}, settings: item.settings },
        history: "skip",
      });
      await tick();
      await tick();
      const params = bridge.calls.find((call) => call.method === "session.open")?.params as {
        teamMode?: boolean;
      };
      assert.equal(params.teamMode, item.expected, JSON.stringify(item));
      assert.equal("teamMode" in params, item.expected !== undefined, JSON.stringify(item));
      await connection.close();
    }
  });

  it("exposes DSH Agent Teams as a toggle and follows team/mode events", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.capabilities.teamMode = true;
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: { cwd: "/repo", env: {}, persist: true, mcpServers: {}, settings: { teamMode: true } },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.open")?.params, {
      cwd: "/repo",
      model: { provider: "deepseek", model: "chat" },
      teamMode: true,
    });
    const teamSetting = () => {
      const config = events.filter((event) => event.type === "session.config").at(-1);
      return config?.type === "session.config"
        ? config.config.settings?.find((setting) => setting.id === "teamMode")
        : undefined;
    };
    assert.equal(teamSetting()?.value, true);
    await connection.send({
      type: "session.configure",
      requestId: "cfg-team",
      sessionId: "paseo-1",
      changes: { settings: { teamMode: false } },
    });
    await tick();
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.configure")?.params, {
      sessionId: "native-new",
      teamMode: false,
    });
    assert.equal(teamSetting()?.value, false);
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "team/mode", seq: 50, time: 7, data: { enabled: true } },
      images: [],
    });
    assert.equal(teamSetting()?.value, true);
    await connection.close();
  });

  it("keeps a resumed session's native Agent Teams selection and reads team/mode events when the result omits it", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.capabilities.teamMode = true;
    bridge.omitTeamModeResult = true;
    bridge.openedEvents = [{ type: "team/mode", seq: 1, time: 1, data: { enabled: true } }];
    const provider = createDshProvider({
      createBridge: async () => bridge,
      detectDshVersion: noVersionWarning,
      configured: () => ({ agentTeamsDefault: false }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-resume",
      sessionId: "paseo-resume",
      persistence: { version: 1, data: { dshSessionId: "native-old" } },
      config: {
        cwd: "/repo",
        env: {},
        persist: true,
        mcpServers: {},
        settings: { teamMode: false },
        providerOptions: { teamMode: false },
      },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    const openParams = bridge.calls
      .filter((call) => call.method === "session.open")
      .map((call) => call.params as { resume?: boolean; teamMode?: boolean });
    assert.deepEqual(openParams, [{ sessionId: "native-old", resume: true, cwd: "/repo" }]);
    assert.equal("teamMode" in openParams[0]!, false);
    const configEvent = events.filter((event) => event.type === "session.config").at(-1);
    assert.equal(
      configEvent?.type === "session.config"
        ? configEvent.config.settings?.find((setting) => setting.id === "teamMode")?.value
        : undefined,
      true,
    );
    await connection.close();
  });

  it("ignores stored Agent Teams choices when the profile has no Agent Teams service", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({
      createBridge: async () => bridge,
      detectDshVersion: noVersionWarning,
      configured: () => ({ agentTeamsDefault: true }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-no-teams",
      sessionId: "paseo-no-teams",
      config: {
        cwd: "/repo",
        env: {},
        persist: false,
        mcpServers: {},
        settings: { teamMode: true },
        providerOptions: { teamMode: true },
      },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    const openParams = bridge.calls.find((call) => call.method === "session.open")?.params as {
      teamMode?: boolean;
    };
    assert.equal("teamMode" in openParams, false);
    const config = events.filter((event) => event.type === "session.config").at(-1);
    assert.equal(
      config?.type === "session.config"
        ? config.config.settings?.some((setting) => setting.id === "teamMode")
        : true,
      false,
    );
    await connection.send({
      type: "session.configure",
      requestId: "cfg-no-teams",
      sessionId: "paseo-no-teams",
      changes: { settings: { teamMode: true } },
    });
    await tick();
    await tick();
    const failure = events.find(
      (event): event is Extract<ProviderEvent, { type: "request.failed" }> => event.type === "request.failed",
    );
    assert.match(failure?.error.message ?? "", /Agent Teams are unavailable in this profile/);
    await connection.close();
  });

  it("follows DSH permission preset changes in the Paseo config", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "permission/preset", seq: 30, time: 4, data: { preset: "workspace-write" } },
      images: [],
    });
    const config = events.filter((event) => event.type === "session.config").at(-1);
    assert.equal(
      config?.type === "session.config" && config.config.settings?.[0]?.value,
      "workspace-write",
    );
    await connection.close();
  });

  it("does not report session usage from an assistant message", async () => {
    // Paseo replaces lastUsage whole; see TimelineProjector.projectAssistantMessage.
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: {
        type: "assistant/message",
        seq: 12,
        time: 2,
        data: {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
          usage: { inputTokens: 3091, outputTokens: 61, cacheReadTokens: 7808 },
        },
      },
      images: [],
    });
    await tick();
    assert.deepEqual(events.filter((event) => event.type === "session.usage"), []);
    await connection.close();
  });

  it("forwards the bridge's usage reading without the internal cache-write count", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    const usage = {
      inputTokens: 3091,
      cachedInputTokens: 7808,
      cacheWriteTokens: 42,
      outputTokens: 61,
      contextWindowUsedTokens: 10899,
      contextWindowMaxTokens: 1000000,
    };
    bridge.notify("session.usage", { sessionId: "native-new", usage });
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { contextWindowUsedTokens: 12000, contextWindowMaxTokens: 1000000 },
    });
    await tick();
    assert.deepEqual(
      events.flatMap((event) => (event.type === "session.usage" ? [event.usage] : [])),
      [{
        inputTokens: 3091,
        cachedInputTokens: 7808,
        outputTokens: 61,
        contextWindowUsedTokens: 10899,
        contextWindowMaxTokens: 1000000,
      }, {
        inputTokens: 3091,
        cachedInputTokens: 7808,
        outputTokens: 61,
        contextWindowUsedTokens: 12000,
        contextWindowMaxTokens: 1000000,
      }],
    );
    await connection.close();
  });

  it("clears stopped usage before publishing session and completed turn metrics", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const sessionId = "native-new";
    bridge.notify("session.event", {
      sessionId, event: { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } }, images: [],
    });
    bridge.notify("session.usage", { sessionId, usage: { inputTokens: 150, outputTokens: 10, contextWindowUsedTokens: 300 } });
    bridge.notify("session.usage", { sessionId, usage: { replacePrevious: true, outputTokens: 20, inputTokens: 200 } });
    bridge.notify("session.usage", { sessionId, usage: { replacePrevious: true } });
    bridge.notify("session.event", {
      sessionId, event: { type: "turn/end", seq: 1, time: 1001, data: { turn: 1, reason: { kind: "completed" } } }, images: [],
    });
    await tick();
    const readings = events.flatMap(event => event.type === "session.usage" ? [event.usage] : []);
    assert.deepEqual(readings.slice(-2), [{ inputTokens: 200, outputTokens: 20 }, {}]);
    const turn = events.findLast(event => event.type === "session.turn" && event.state === "completed");
    assert.equal(turn?.type, "session.turn");
    assert.ok(!turn.metrics?.some(metric => metric.label === "Tokens" || metric.label === "Cache"));
    const metrics = events.findLast(event => event.type === "session.metrics");
    assert.deepEqual(metrics?.type === "session.metrics" && metrics.metrics, [{ label: "Turns", value: "1" }]);
    await connection.close();
  });

  it("reports session metrics after ready when usage changes", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 1200, cachedInputTokens: 300, cacheWriteTokens: 0, outputTokens: 400 },
    });
    await tick();
    const readyAt = events.findIndex((event) => event.type === "session.ready");
    const reportedAt = events.findIndex((event) => event.type === "session.metrics");
    assert.ok(readyAt >= 0, "session.ready should be emitted");
    assert.ok(reportedAt > readyAt, "session.metrics should follow session.ready");
    const reported = events[reportedAt];
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "0" },
      { label: "Tokens", value: "1.2K ↑ · 400 ↓" },
      { label: "Cache", value: "20%" },
    ]);
    await connection.close();
  });

  it("holds session metrics until the session is ready", async () => {
    const bridge = new FakeBridge();
    let release!: () => void;
    const versionGate = new Promise<string>((resolve) => { release = () => resolve(PLUGIN_VERSION); });
    const provider = createDshProvider({
      createBridge: async () => bridge,
      detectDshVersion: () => versionGate,
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: SESSION_METRICS_CAPABILITIES,
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const opening = connection.send({
      type: "session.open",
      requestId: "open-gate",
      sessionId: "paseo-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 900, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 50 },
    });
    await tick();
    assert.ok(!events.some((event) => event.type === "session.ready"), "still opening");
    assert.deepEqual(events.filter((event) => event.type === "session.metrics"), []);
    release();
    await opening;
    await tick();
    const metrics = events.filter((event) => event.type === "session.metrics");
    assert.equal(metrics.length, 1);
    assert.deepEqual(metrics[0]?.type === "session.metrics" ? metrics[0].metrics : undefined, [
      { label: "Turns", value: "0" },
      { label: "Tokens", value: "900 ↑ · 50 ↓" },
      { label: "Cache", value: "10%" },
    ]);
    await connection.close();
  });

  it("advertises session metrics only to hosts that offer them", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const modern = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.metrics"],
    });
    assert.ok(modern.capabilities.includes("session.metrics"));
    await modern.close();
    const older = await provider.connect({ versions: [1], capabilities: ["prompt.message"] });
    assert.ok(!older.capabilities.includes("session.metrics"));
    await older.close();
  });

  it("reports model, elapsed, token and cache metrics for a completed turn", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const startedAt = 1_700_000_000_000;
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 1000, cachedInputTokens: 3000, cacheWriteTokens: 1000, outputTokens: 500 },
    });
    let release!: () => void;
    bridge.promptGate = new Promise<void>((resolve) => { release = resolve; });
    const sending = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-metrics", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "measure me" }] } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 30, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 2000, cachedInputTokens: 6000, cacheWriteTokens: 1000, outputTokens: 800 },
    });
    release();
    await sending;
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 31, time: startedAt + 12_400, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    const completed = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "12.4s" },
      { label: "Tokens", value: "1.0K ↑ · 300 ↓" },
      { label: "Cache", value: "75%", tone: "ok" },
    ]);
    const reported = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "1" },
      { label: "Tokens", value: "2.0K ↑ · 800 ↓" },
      { label: "Cache", value: "67%", tone: "ok" },
    ]);
    await connection.close();
  });

  it("measures a turn that ends before the prompt RPC returns", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const startedAt = 1_700_000_000_000;
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    });
    let release!: () => void;
    bridge.promptGate = new Promise<void>((resolve) => { release = resolve; });
    const sending = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-early", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "finish early" }] } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 32, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 500, cachedInputTokens: 500, cacheWriteTokens: 0, outputTokens: 100 },
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 33, time: startedAt + 5_000, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    release();
    await sending;
    await tick();
    const completedTurns = events.filter((event) => event.type === "session.turn" && event.state === "completed");
    assert.equal(completedTurns.length, 1, "a deferred turn finishes once");
    const completed = completedTurns[0];
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "5.0s" },
      { label: "Tokens", value: "500 ↑ · 100 ↓" },
      { label: "Cache", value: "50%", tone: "ok" },
    ]);
    await connection.close();
  });

  it("drops the first turn clock when an idle report is deferred", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const startedAt = 1_700_000_000_000;
    let release!: () => void;
    bridge.promptGate = new Promise<void>((resolve) => { release = resolve; });
    const sending = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-idle", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "idle first" }] } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 48, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.status", { sessionId: "native-new", status: "running" });
    bridge.notify("session.status", { sessionId: "native-new", status: "idle" });
    await tick();
    // A second native turn starts while the prompt RPC is still pending.
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 49, time: startedAt + 10_000, data: { turn: 2 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 50, time: startedAt + 12_000, data: { turn: 2, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    release();
    await sending;
    await tick();
    const completedTurns = events.filter((event) => event.type === "session.turn" && event.state === "completed");
    assert.equal(completedTurns.length, 1, "the idle report should finish once");
    const completed = completedTurns[0];
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "2.0s" },
    ]);
    await connection.close();
  });

  it("drops a measurement when the prompt RPC fails", async () => {
    const bridge = new FakeBridge();
    bridge.promptFailsAfterStart = true;
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-rpc-fail", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "fail" }] } },
    });
    await tick();
    const startedAt = 1_700_000_010_000;
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 91, time: startedAt, data: { turn: 2 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 92, time: startedAt + 2_000, data: { turn: 2, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    const completed = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "2.0s" },
    ]);
    await connection.close();
  });

  it("keeps session metrics off a host that did not negotiate them", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    bridge.openedUsage = { inputTokens: 100, outputTokens: 50 };
    const { connection, events } = await openSession(bridge, ["prompt.message"]);
    assert.deepEqual(events.filter((event) => event.type === "session.metrics"), []);
    const startedAt = 1_700_000_000_000;
    let release!: () => void;
    bridge.promptGate = new Promise<void>((resolve) => { release = resolve; });
    const sending = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-old", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "old host" }] } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 34, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 35, time: startedAt + 1_000, data: { turn: 1, reason: { kind: "completed" } } },
      images: [],
    });
    release();
    await sending;
    await tick();
    assert.deepEqual(events.filter((event) => event.type === "session.metrics"), []);
    const completed = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "1.0s" },
    ]);
    await connection.close();
  });

  it("starts a stored session with its recorded turns and token totals", async () => {
    const bridge = new FakeBridge();
    bridge.openedEvents = [
      { type: "turn/end", seq: 1, time: 1_700_000_000_000, data: { turn: 1, reason: { kind: "completed" } } },
      { type: "turn/end", seq: 2, time: 1_700_000_001_000, data: { turn: 2, reason: { kind: "completed" } } },
      { type: "turn/end", seq: 3, time: 1_700_000_001_500, data: { turn: 3, reason: { kind: "error", error: { message: "boom" } } } },
      { type: "turn/end", seq: 4, time: 1_700_000_001_000, data: { turn: 2, reason: { kind: "completed" } } },
      { type: "turn/end", seq: 5, time: 1_700_000_001_800, data: { turn: 4, reason: { kind: "max-tokens" } } },
    ];
    bridge.openedUsage = {
      inputTokens: 5000,
      cachedInputTokens: 1000,
      cacheWriteTokens: 0,
      outputTokens: 2000,
    };
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const reported = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "3" },
      { label: "Tokens", value: "5.0K ↑ · 2.0K ↓" },
      { label: "Cache", value: "17%" },
    ]);
    const startedAt = 1_700_000_002_000;
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 6, time: startedAt, data: { turn: 5 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 6000, cachedInputTokens: 1200, cacheWriteTokens: 0, outputTokens: 2300 },
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 7, time: startedAt + 1_500, data: { turn: 5, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    const completed = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "1.5s" },
      { label: "Tokens", value: "1.0K ↑ · 300 ↓" },
      { label: "Cache", value: "17%" },
    ]);
    const after = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(after?.type === "session.metrics" ? after.metrics : undefined, [
      { label: "Turns", value: "4" },
      { label: "Tokens", value: "6.0K ↑ · 2.3K ↓" },
      { label: "Cache", value: "17%" },
    ]);
    await connection.close();
  });

  it("reports zero turns when a stored session has no turn history", async () => {
    const bridge = new FakeBridge();
    bridge.openedUsage = {
      inputTokens: 5000,
      cachedInputTokens: 1000,
      cacheWriteTokens: 0,
      outputTokens: 2000,
    };
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const reported = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "0" },
      { label: "Tokens", value: "5.0K ↑ · 2.0K ↓" },
      { label: "Cache", value: "17%" },
    ]);
    await connection.close();
  });

  it("defers turn token metrics until a resumed session has a baseline", async () => {
    const bridge = new FakeBridge();
    // A warm-up fold with zero token buckets is not a token baseline.
    bridge.openedUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      contextWindowUsedTokens: 90000,
      contextWindowMaxTokens: 128000,
    };
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: [...SESSION_METRICS_CAPABILITIES, "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-old",
      sessionId: "paseo-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
      persistence: { version: 1, data: { dshSessionId: "native-old" } },
    });
    await tick();
    const startedAt = 1_700_000_000_000;
    bridge.notify("session.event", {
      sessionId: "native-old",
      event: { type: "turn/start", seq: 40, time: startedAt, data: { turn: 9 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-old",
      usage: { contextWindowUsedTokens: 95000, contextWindowMaxTokens: 128000 },
    });
    bridge.notify("session.usage", {
      sessionId: "native-old",
      usage: { inputTokens: 5000, cachedInputTokens: 1000, cacheWriteTokens: 0, outputTokens: 2000 },
    });
    bridge.notify("session.usage", {
      sessionId: "native-old",
      usage: { inputTokens: 5100, cachedInputTokens: 1050, cacheWriteTokens: 0, outputTokens: 2050 },
    });
    bridge.notify("session.event", {
      sessionId: "native-old",
      event: { type: "turn/end", seq: 41, time: startedAt + 2_000, data: { turn: 9, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    const first = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(first?.type === "session.turn" ? first.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "2.0s" },
    ]);
    const reported = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "1" },
      { label: "Tokens", value: "5.1K ↑ · 2.1K ↓" },
      { label: "Cache", value: "17%" },
    ]);

    // The next turn starts from the total that arrived during the first turn.
    bridge.notify("session.event", {
      sessionId: "native-old",
      event: { type: "turn/start", seq: 42, time: startedAt + 10_000, data: { turn: 10 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-old",
      usage: { inputTokens: 5200, cachedInputTokens: 1100, cacheWriteTokens: 0, outputTokens: 2100 },
    });
    bridge.notify("session.event", {
      sessionId: "native-old",
      event: { type: "turn/end", seq: 43, time: startedAt + 12_000, data: { turn: 10, reason: { kind: "completed" } } },
      images: [],
    });
    await tick();
    const second = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(second?.type === "session.turn" ? second.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "2.0s" },
      { label: "Tokens", value: "100 ↑ · 50 ↓" },
      { label: "Cache", value: "33%" },
    ]);
    await connection.close();
  });

  it("leaves a canceled turn without footer metrics but keeps its usage", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const startedAt = 1_700_000_000_000;
    let release!: () => void;
    bridge.promptGate = new Promise<void>((resolve) => { release = resolve; });
    const sending = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-stop", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "stop" }] } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 36, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.usage", {
      sessionId: "native-new",
      usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 50 },
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 37, time: startedAt + 2_000, data: { turn: 1, reason: { kind: "aborted" } } },
      images: [],
    });
    release();
    await sending;
    await tick();
    const canceled = events.findLast((event) => event.type === "session.turn" && event.state === "canceled");
    assert.ok(canceled && canceled.type === "session.turn");
    assert.equal(canceled.metrics, undefined);
    const reported = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "0" },
      { label: "Tokens", value: "100 ↑ · 50 ↓" },
      { label: "Cache", value: "0%" },
    ]);
    await connection.close();
  });

  it("leaves a failed turn without footer metrics", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const startedAt = 1_700_000_000_000;
    let release!: () => void;
    bridge.promptGate = new Promise<void>((resolve) => { release = resolve; });
    const sending = connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-fail", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "fail" }] } },
    });
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 44, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 45, time: startedAt + 2_000, data: { turn: 1, reason: { kind: "error", error: { message: "boom" } } } },
      images: [],
    });
    release();
    await sending;
    await tick();
    const failed = events.findLast((event) => event.type === "session.turn" && event.state === "failed");
    assert.ok(failed && failed.type === "session.turn");
    assert.equal(failed.metrics, undefined);
    await connection.close();
  });

  it("counts a completed turn that carries a warning", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge, SESSION_METRICS_CAPABILITIES);
    const startedAt = 1_700_000_000_000;
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/start", seq: 46, time: startedAt, data: { turn: 1 } },
      images: [],
    });
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: { type: "turn/end", seq: 47, time: startedAt + 1_000, data: { turn: 1, reason: { kind: "max-tokens" } } },
      images: [],
    });
    await tick();
    const completed = events.findLast((event) => event.type === "session.turn" && event.state === "completed");
    assert.deepEqual(completed?.type === "session.turn" ? completed.metrics : undefined, [
      { label: "Model", value: "DeepSeek Chat" },
      { label: "Elapsed", value: "1.0s" },
    ]);
    const reported = events.findLast((event) => event.type === "session.metrics");
    assert.deepEqual(reported?.type === "session.metrics" ? reported.metrics : undefined, [
      { label: "Turns", value: "1" },
    ]);
    await connection.close();
  });

  it("forwards images, uploaded files and context attachments to the bridge", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    assert.ok(connection.capabilities.includes("prompt.image"));
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "client-i",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "check" },
            { type: "image", data: "AA==", mimeType: "image/png" },
            { type: "uploaded_file", id: "u", fileName: "a.log", mimeType: "text/plain", size: 3, path: "/tmp/a.log" },
            { type: "github_issue", mimeType: "application/github-issue", number: 7, title: "Bug", url: "https://x/7" },
          ],
        },
      },
    });
    await tick();
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.prompt")?.params, {
      sessionId: "native-new",
      content: [
        { type: "text", text: "check" },
        { type: "image", mediaType: "image/png", data: "AA==" },
        { type: "file", path: "/tmp/a.log", name: "a.log" },
        { type: "text", text: "GitHub Issue #7: Bug\nhttps://x/7" },
      ],
    });
    assert.ok(events.some((event) =>
      event.type === "timeline.item" && event.item.type === "user_message" &&
      event.item.text === "check\n[image]\n[file: a.log]\nGitHub Issue #7: Bug\nhttps://x/7"));
    await connection.close();
  });

  it("reports the DSH failure message when a turn fails", async () => {
    const bridge = new FakeBridge(new Set(), false, false);
    const { connection, events } = await openSession(bridge);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hi" }] } },
    });
    await tick();
    await tick();
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: {
        type: "turn/end",
        seq: 5,
        time: 1,
        data: { turn: 1, reason: { kind: "error", error: { message: "429 rate limited", code: "RATE_LIMIT", status: 429 } } },
      },
      images: [],
    });
    const failed = events.find((event) => event.type === "session.turn" && event.state === "failed");
    assert.deepEqual(failed?.type === "session.turn" && failed.error, {
      message: "[RATE_LIMIT] 429 rate limited",
      code: "RATE_LIMIT",
      diagnostic: "HTTP 429",
    });
    await connection.close();
  });

  it("correlates the optimistic user message and terminalizes an instant turn once", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "client-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
    await tick();
    await tick();

    assert.ok(events.some((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "client-1"));
    assert.deepEqual(
      events.filter((event) => event.type === "session.turn").map((event) => event.state),
      ["started", "completed"],
    );
    await connection.close();
  });

  it("resumes persistence without overriding the historical model or preset", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "session.configure"],
    });
    connection.onEvent(() => {});
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true, model: "deepseek/chat", mode: "default" },
      persistence: { version: 1, data: { dshSessionId: "native-old" } },
      history: "replay",
    });
    await tick();

    const open = bridge.calls.find((call) => call.method === "session.open");
    assert.deepEqual(open?.params, { sessionId: "native-old", resume: true, cwd: "/repo" });
    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "paseo-1",
      changes: { settings: { permissionPreset: "workspace-write" } },
    });
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.configure")?.params, {
      sessionId: "native-old",
      permissionPreset: "workspace-write",
    });
    await connection.close();
  });

  it("attributes MCP tool calls and approvals only to unambiguous session servers", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: ["permission", "permission.tool_policy"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      const server = { type: "stdio" as const, command: "mcp" };
      await connection.send({
        type: "session.open", sessionId: "paseo-1", requestId: "open",
        config: {
          cwd: "/repo", env: {}, settings: {}, persist: true,
          mcpServers: { docs: server, files: server, docs__private: server },
          toolPolicy: { preapproved: [{ kind: "mcp", server: "docs__private", tool: "read" }] },
        },
        history: "skip",
      });
      await tick();
      assert.deepEqual((bridge.calls.find((call) => call.method === "session.open")?.params as
        BridgeMethods["session.open"]["params"]).preapprovedTools, [{ server: "docs__private", tool: "read" }]);
      const tools = [
        ["mcp__docs__read", { server: "docs", tool: "read" }],
        ["mcp__files__read", { server: "files", tool: "read" }],
        ["read", undefined],
        ["mcp__unknown__read", undefined],
        ["mcp__docs__private__read", { server: "docs__private", tool: "read" }],
        ["mcp__docs__some_tool_0123456789ab", undefined],
        ["mcp__docs__load_tools", { server: "docs", tool: "load_tools" }],
      ] as const;
      for (const [name, expected] of tools) {
        bridge.notify("session.event", {
          sessionId: "native-new", images: [],
          event: { type: "assistant/message", seq: 1, time: 1, data: {
            content: [{ type: "tool-call", id: name, name, arguments: {} }],
          } },
        });
        const initial = events.at(-1);
        assert.ok(initial?.type === "timeline.item" && initial.item.type === "tool_call");
        assert.equal(initial.item.mcp, undefined, "the assistant message alone cannot establish MCP identity");
        if (expected) bridge.notify("session.mcp_tool", {
          sessionId: "native-new", callId: name, name, mcp: expected,
        });
        bridge.notify("interaction.request", {
          sessionId: "native-new", kind: "approval", requestId: name, toolName: name,
          ...(expected ? { mcp: expected } : {}),
        });
        const call = events.findLast((event) =>
          event.type === "timeline.item" && event.item.type === "tool_call" && event.item.name === name);
        const approval = events.find((event) => event.type === "session.permission" && event.request.name === name);
        assert.ok(call?.type === "timeline.item" && call.item.type === "tool_call");
        assert.ok(approval?.type === "session.permission");
        for (const item of [call.item, approval.request]) {
          assert.deepEqual("mcp" in item ? item.mcp : undefined, expected, name);
        }
      }
    } finally {
      await connection.close();
    }
  });

  it("passes Paseo launch environment and permission preset to the session bridge", async () => {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge();
    const launches: Array<SessionLaunch | undefined> = [];
    const provider = createDshProvider({
      createBridge: async (launch) => {
        launches.push(launch);
        return launch ? runtime : discovery;
      },
      detectDshVersion: noVersionWarning,
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.configure", "permission.tool_policy"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: { PASEO_LAUNCH_TOKEN: "session-value" },
        mcpServers: {
          paseo: { type: "http", url: "http://127.0.0.1:6767/mcp/agents", headers: { Authorization: "Bearer t" } },
          files: { type: "stdio", command: "mcp-files", args: ["--root", "/repo"] },
        },
        toolPolicy: { preapproved: [{ kind: "mcp", server: "paseo", tool: "create_agent" }] },
        systemPrompt: "Follow the Paseo daemon rules.",
        settings: { permissionPreset: "workspace-write" },
        persist: false,
      },
      history: "skip",
    });
    await tick();
    await tick();

    assert.deepEqual(launches, [
      undefined,
      {
        env: { PASEO_LAUNCH_TOKEN: "session-value" },
        ephemeral: true,
        mcpServers: [
          {
            serverName: "paseo",
            transport: "streamable-http",
            url: "http://127.0.0.1:6767/mcp/agents",
            headers: { Authorization: "Bearer t" },
          },
          { serverName: "files", transport: "stdio", command: "mcp-files", args: ["--root", "/repo"] },
        ],
      },
    ]);
    assert.deepEqual(runtime.calls.find((call) => call.method === "session.open")?.params, {
      cwd: "/repo",
      model: { provider: "deepseek", model: "chat" },
      permissionPreset: "workspace-write",
      systemPrompt: "Follow the Paseo daemon rules.",
      preapprovedTools: [{ server: "paseo", tool: "create_agent" }],
    });
    const opened = events.find((event) => event.type === "session.opened");
    assert.equal(opened?.type === "session.opened" && "persistence" in opened, false);
    const config = events.find((event) => event.type === "session.config");
    assert.equal(
      config?.type === "session.config" ? config.config.settings?.[0]?.value : undefined,
      "workspace-write",
    );
    await connection.close();
  });

  it("applies stored providerOptions when creating a session", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: {},
        persist: false,
        settings: {},
        mcpServers: {},
        providerOptions: { permissionPreset: "workspace-write", planMode: false },
      },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.open")?.params, {
      cwd: "/repo",
      model: { provider: "deepseek", model: "chat" },
      permissionPreset: "workspace-write",
    });
    await connection.close();
  });

  it("ignores a stored permission preset this profile no longer has", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: {},
        persist: false,
        settings: {},
        mcpServers: {},
        providerOptions: { permissionPreset: "removed-preset" },
      },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.open")?.params, {
      cwd: "/repo",
      model: { provider: "deepseek", model: "chat" },
    });
    await connection.close();
  });

  it("skips a stored plan toggle when the profile has no plan command", async () => {
    const bridge = new FakeBridge();
    bridge.hasPlanCommand = false;
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: {},
        persist: false,
        settings: {},
        mcpServers: {},
        providerOptions: { planMode: true },
      },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    assert.deepEqual(
      bridge.calls.filter((call) => call.method === "session.command"),
      [],
    );
    await connection.close();
  });

  it("sends the stored plan toggle when the profile supports it", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: {},
        persist: false,
        settings: {},
        mcpServers: {},
        providerOptions: { planMode: true },
      },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.command")?.params, {
      sessionId: "native-new",
      name: "plan",
      arguments: "",
    });
    const configEvent = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.config" }> => event.type === "session.config",
    );
    assert.equal(
      configEvent?.config.settings?.find((setting) => setting.id === "planMode")?.value,
      true,
    );
    await connection.close();
  });

  it("rejects an unknown explicit permission preset when creating a session", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: {},
        persist: false,
        settings: { permissionPreset: "removed-preset" },
        mcpServers: {},
      },
      history: "skip",
    });
    await tick();
    await tick();
    const failure = events.find(
      (event): event is Extract<ProviderEvent, { type: "request.failed" }> => event.type === "request.failed",
    );
    assert.match(failure?.error.message ?? "", /Unknown DSH permission preset: removed-preset/);
    assert.equal(bridge.calls.some((call) => call.method === "session.open"), false);
    await connection.close();
  });

  it("resumes an agent with stored providerOptions without overriding DSH history", async () => {
    const bridge = new FakeBridge();
    bridge.openedEvents = [
      { type: "plan/mode", seq: 1, time: 1, data: { active: true } },
      { type: "plan/mode", seq: 2, time: 2, data: { active: false } },
    ];
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.persistence"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "paseo-1",
      persistence: { version: 1, data: { dshSessionId: "native-old" } },
      config: {
        cwd: "/repo",
        env: {},
        persist: true,
        settings: {},
        mcpServers: {},
        providerOptions: { permissionPreset: "workspace-write", planMode: true },
      },
      history: "replay",
    });
    await tick();
    await tick();
    assert.equal(events.some((event) => event.type === "request.failed"), false);
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.open")?.params, {
      sessionId: "native-old",
      resume: true,
      cwd: "/repo",
    });
    assert.deepEqual(
      bridge.calls.filter((call) => call.method === "session.command"),
      [],
    );
    const configEvent = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.config" }> => event.type === "session.config",
    );
    assert.equal(
      configEvent?.config.settings?.find((setting) => setting.id === "planMode")?.value,
      false,
    );
    assert.equal(
      configEvent?.config.settings?.find((setting) => setting.id === "permissionPreset")?.value,
      "read-only",
    );
    await connection.close();
  });

  it("rejects unknown or mistyped providerOptions", () => {
    const base = { cwd: "/repo", env: {}, persist: false, mcpServers: {}, settings: {} };
    assert.throws(
      () => validateSessionConfig({ ...base, providerOptions: { auto_accept: true } }),
      /DSH does not support session config: providerOptions\.auto_accept/,
    );
    assert.throws(
      () => validateSessionConfig({ ...base, providerOptions: { permissionPreset: 1 } }),
      /DSH providerOptions\.permissionPreset must be a string/,
    );
    assert.throws(
      () => validateSessionConfig({ ...base, providerOptions: { planMode: "on" } }),
      /DSH providerOptions\.planMode must be a boolean/,
    );
    assert.throws(
      () => validateSessionConfig({ ...base, providerOptions: { teamMode: "on" } }),
      /DSH providerOptions\.teamMode must be a boolean/,
    );
    assert.throws(
      () => validateSessionConfig({ ...base, settings: { teamMode: "on" } }),
      /DSH teamMode must be a boolean/,
    );
  });

  it("reports a queued configure failure to Paseo", async () => {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge(new Set(["session.configure"]));
    const provider = createDshProvider({ createBridge: async (env) => env ? runtime : discovery, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.configure"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);
    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "paseo-1",
      changes: { mode: "default" },
    });
    await tick();
    await tick();

    assert.ok(events.some((event) => event.type === "request.failed" && event.requestId === "configure-1"));
    await connection.close();
  });

  it("rejects a DSH question and resolves its card exactly once", async () => {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge(new Set(), true);
    const provider = createDshProvider({ createBridge: async (env) => env ? runtime : discovery, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: ["permission"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);
    runtime.notify("interaction.request", {
      sessionId: "native-new",
      requestId: "question-1",
      kind: "questions",
      questions: [{ id: "q1", question: "Continue?" }],
    });
    await connection.send({
      type: "session.permission",
      sessionId: "paseo-1",
      permissionId: "question-1",
      response: { behavior: "deny" },
    });
    await tick();

    assert.deepEqual(runtime.calls.find((call) => call.method === "interaction.respond")?.params, {
      requestId: "question-1",
      outcome: "rejected",
    });
    assert.equal(
      events.filter((event) => event.type === "session.permission_resolved").length,
      1,
    );
    runtime.notify("interaction.request", {
      sessionId: "native-new",
      requestId: "approval-1",
      kind: "approval",
      toolName: "shell",
    });
    await connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-1",
    });
    await tick();
    assert.ok(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === "approval-1",
      ),
    );
    await connection.close();
  });

  it("closes the Paseo session when the native close request fails", async () => {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge(new Set(["session.close"]), false, false);
    const provider = createDshProvider({ createBridge: async (env) => env ? runtime : discovery, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "client-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
    await tick();
    await connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "paseo-1",
    });
    await tick();
    await tick();

    assert.ok(events.some((event) => event.type === "session.closed"));
    assert.ok(
      events.some(
        (event) => event.type === "session.turn" && event.state === "canceled",
      ),
    );
    assert.ok(
      events.some(
        (event) => event.type === "request.failed" && event.requestId === "close-1",
      ),
    );
    await connection.close();
  });

  it("closes a failed bridge immediately", async () => {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge();
    const provider = createDshProvider({ createBridge: async (env) => env ? runtime : discovery, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);
    runtime.fail(new Error("invalid bridge output"));
    await tick();

    assert.equal(runtime.closeCount, 1);
    assert.ok(events.some((event) => event.type === "session.runtime_failed"));
    await connection.close();
  });

  it("warns in the timeline on a dsh version-line mismatch but keeps the session usable", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({
      createBridge: async () => bridge,
      detectDshVersion: async () => "0.9.9-rc.1",
    });
    const connection = await provider.connect({ versions: [1], capabilities: ["prompt.message"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);

    const warning = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "notification" && event.item.level === "warning",
    );
    assert.ok(warning, "expected a version-mismatch warning notification");
    const message = warning?.type === "timeline.item" && warning.item.type === "notification" ? warning.item.message : "";
    assert.match(message, /0\.9\.9-rc\.1/);
    assert.match(message, new RegExp(`${escapeRegExp(versionLine(PLUGIN_VERSION)!)}\\.\\*`));
    assert.ok(events.some((event) => event.type === "session.ready"));

    // The session still works: DSH's own handshake is what can block startup, not this check.
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "client-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hi" }] } },
    });
    await tick();
    await tick();
    assert.ok(events.some((event) => event.type === "session.turn" && event.state === "completed"));
    await connection.close();
  });

  it("warns instead of blocking when the dsh version cannot be confirmed", async () => {
    const bridge = new FakeBridge();
    const provider = createDshProvider({
      createBridge: async () => bridge,
      detectDshVersion: async () => "",
    });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);

    const warning = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "notification" && event.item.level === "warning",
    );
    assert.ok(warning, "expected an unconfirmed-version warning notification");
    assert.ok(events.some((event) => event.type === "session.ready"));
    await connection.close();
  });
});

async function openTestSession(connection: Awaited<ReturnType<ReturnType<typeof createDshProvider>["connect"]>>): Promise<void> {
  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-1",
    config: {
      cwd: "/repo",
      env: { PASEO_TEST: "1" },
      mcpServers: {},
      settings: {},
      persist: true,
    },
    history: "skip",
  });
  await tick();
  await tick();
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function flushTicks(count = 3): Promise<void> {
  for (let index = 0; index < count; index += 1) await tick();
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const SESSION_METRICS_CAPABILITIES = ["prompt.message", "session.metrics"];

async function openSession(
  bridge: FakeBridge,
  capabilities = ["prompt.message", "prompt.command", "prompt.image", "session.persistence", "session.configure", "prompt.steer"],
) {
  const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
  const connection = await provider.connect({
    versions: [1],
    capabilities,
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-1",
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await tick();
  return { connection, events };
}

/** A provider whose discovery and session bridges are distinct, so replacement is observable. */
function createSessionBridgeProvider() {
  const discovery = new FakeBridge();
  const sessionBridges: FakeBridge[] = [];
  const provider = createDshProvider({
    createBridge: async (launch) => {
      if (!launch) return discovery;
      const bridge = new FakeBridge();
      sessionBridges.push(bridge);
      return bridge;
    },
    detectDshVersion: noVersionWarning,
  });
  return { provider, discovery, sessionBridges };
}

describe("dsh provider shutdown during startup", () => {
  const input: Extract<ProviderInput, { type: "session.open" }> = {
    type: "session.open", requestId: "open-1", sessionId: "paseo-1", history: "skip",
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
  };

  it("does not start a queued open after the connection closes", async () => {
    const discovery = new FakeBridge();
    let launches = 0;
    const provider = createDshProvider({ createBridge: async () => { launches += 1; return discovery; }, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const sending = connection.send(input);
    await connection.close();
    await sending;
    await tick();
    assert.equal(launches, 1);
    assert.equal(discovery.closeCount, 1);
    assert.equal(discovery.calls.length, 0);
  });

  it("waits for an in-flight launch and closes it without opening a session", async () => {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge();
    const launch = deferred<DshBridge>();
    let launches = 0;
    const provider = createDshProvider({
      createBridge: () => ++launches === 1 ? Promise.resolve(discovery) : launch.promise,
      detectDshVersion: noVersionWarning,
    });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    await connection.send(input);
    await tick();
    let firstClosed = false;
    let secondClosed = false;
    const first = connection.close().then(() => { firstClosed = true; });
    const second = connection.close().then(() => { secondClosed = true; });
    await tick();
    const closedBeforeLaunch = firstClosed || secondClosed;
    launch.resolve(runtime);
    await Promise.all([first, second]);
    await tick();
    assert.equal(closedBeforeLaunch, false);
    assert.equal(runtime.closeCount, 1);
    assert.deepEqual(runtime.calls, []);
  });

  for (const blockedMethod of ["session.open", "session.commands"] as const) {
    it(`closes an acquired bridge while ${blockedMethod} is pending`, async () => {
      const entered = deferred<void>();
      const resume = deferred<void>();
      class StartingBridge extends FakeBridge {
        override async request<Name extends keyof BridgeMethods>(method: Name, params: BridgeMethods[Name]["params"]): Promise<BridgeMethods[Name]["result"]> {
          if (method === blockedMethod) { entered.resolve(); await resume.promise; }
          return super.request(method, params);
        }
      }
      const discovery = new FakeBridge();
      const runtime = new StartingBridge();
      const provider = createDshProvider({ createBridge: async (launch) => launch ? runtime : discovery, detectDshVersion: noVersionWarning });
      const connection = await provider.connect({ versions: [1], capabilities: [] });
      const events: ProviderEvent[] = [];
      connection.onEvent(event => events.push(event));
      await connection.send(input);
      await entered.promise;
      let closed = false;
      const closing = connection.close().then(() => { closed = true; });
      await tick();
      const closedBeforeResponse = closed;
      const cleanupStarted = runtime.closeCount;
      resume.resolve();
      await closing;
      await tick();
      assert.equal(closedBeforeResponse, false);
      assert.equal(cleanupStarted, 1);
      assert.equal(runtime.closeCount, 1);
      assert.equal(events.some(event => event.type === "session.ready"), false);
      if (blockedMethod === "session.open") {
        assert.equal(runtime.calls.some(call => call.method === "session.commands"), false);
      }
    });
  }

  it("finishes closing when an in-flight launch rejects", async () => {
    const discovery = new FakeBridge();
    const launch = deferred<DshBridge>();
    let launches = 0;
    const provider = createDshProvider({ createBridge: () => ++launches === 1 ? Promise.resolve(discovery) : launch.promise, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    await connection.send(input);
    await tick();
    const closing = connection.close();
    launch.reject(new Error("startup failed"));
    await closing;
    assert.equal(discovery.closeCount, 1);
  });
});

describe("dsh provider runtime safety", () => {
  const defaultCapabilities = ["prompt.message", "session.configure", "session.persistence", "session.can_stop_runtime"];

  async function setup(runtime: FakeBridge, capabilities = defaultCapabilities, persist = true) {
    const discovery = new FakeBridge();
    const provider = createDshProvider({ createBridge: async (launch) => launch ? runtime : discovery, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open", requestId: "open-1", sessionId: "paseo-1", history: "skip",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist },
    });
    await tick();
    await tick();
    return { connection, events };
  }

  it("negotiates session.can_stop_runtime for new hosts and drops it for older hosts", async () => {
    const { connection: modern, events: modernEvents } = await setup(new FakeBridge());
    const opened = modernEvents.find((event) => event.type === "session.opened");
    assert.ok(modern.capabilities.includes("session.can_stop_runtime"));
    assert.ok(opened?.type === "session.opened" && opened.capabilities.includes("session.can_stop_runtime"));
    await modern.close();

    const { connection: legacy } = await setup(new FakeBridge(), ["prompt.message", "session.persistence"]);
    assert.equal(legacy.capabilities.includes("session.can_stop_runtime"), false);
    await assert.rejects(
      () => legacy.send({ type: "session.can_stop_runtime", requestId: "stop-0", sessionId: "paseo-1" }),
      /session\.can_stop_runtime/,
    );
    await legacy.close();
  });

  it("queries the session bridge with a bounded timeout and preserves the session state", async () => {
    const runtime = new FakeBridge();
    const { connection, events } = await setup(runtime);

    for (const expected of [true, false]) {
      runtime.canStop = expected;
      await connection.send({ type: "session.can_stop_runtime", requestId: `stop-${expected}`, sessionId: "paseo-1" });
      await tick();
      await tick();
      assert.deepEqual(
        events.find((event) => "requestId" in event && event.requestId === `stop-${expected}`),
        { type: "session.can_stop_runtime", requestId: `stop-${expected}`, sessionId: "paseo-1", canStop: expected },
      );
    }
    const safetyCalls = runtime.calls.filter((call) => call.method === "session.can_stop_runtime");
    assert.deepEqual(safetyCalls, [
      { method: "session.can_stop_runtime", params: { sessionId: "native-new" }, timeoutMs: 5_000 },
      { method: "session.can_stop_runtime", params: { sessionId: "native-new" }, timeoutMs: 5_000 },
    ]);
    assert.equal(runtime.closeCount, 0);
    assert.equal(events.some((event) => event.type === "session.closed"), false);
    assert.equal(events.some((event) => event.type === "request.completed"), false);
    await connection.close();
  });

  it("answers false without waiting on the session lane while a turn or configure is running", async () => {
    const configureGate = deferred<void>();
    class SlowConfigureBridge extends FakeBridge {
      override async request<Name extends keyof BridgeMethods>(method: Name, params: BridgeMethods[Name]["params"], timeoutMs?: number): Promise<BridgeMethods[Name]["result"]> {
        if (method === "session.configure") await configureGate.promise;
        return super.request(method, params, timeoutMs);
      }
    }
    const runtime = new SlowConfigureBridge(new Set(), false, false);
    const { connection, events } = await setup(runtime);

    // Admitted configure work is still in the lane.
    void connection.send({
      type: "session.configure",
      requestId: "cfg-1",
      sessionId: "paseo-1",
      changes: { model: "deepseek/chat" },
    });
    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-pending-op", sessionId: "paseo-1" });
    await tick();
    assert.deepEqual(
      events.find((event) => "requestId" in event && event.requestId === "stop-pending-op"),
      { type: "session.can_stop_runtime", requestId: "stop-pending-op", sessionId: "paseo-1", canStop: false },
    );

    configureGate.resolve();
    await tick();
    await tick();

    // Start a turn that remains active.
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "c-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "work" }] } },
    });
    await tick();
    await tick();
    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-active-turn", sessionId: "paseo-1" });
    await tick();
    assert.deepEqual(
      events.find((event) => "requestId" in event && event.requestId === "stop-active-turn"),
      { type: "session.can_stop_runtime", requestId: "stop-active-turn", sessionId: "paseo-1", canStop: false },
    );
    assert.equal(runtime.calls.some((call) => call.method === "session.can_stop_runtime"), false);
    await connection.close();
  });

  for (const blockedBy of ["non-persistent session", "pending interaction"] as const) {
    it(`answers false without a bridge query for a ${blockedBy}`, async () => {
      const runtime = new FakeBridge();
      const { connection, events } = await setup(runtime, defaultCapabilities, blockedBy !== "non-persistent session");
      if (blockedBy === "pending interaction") {
        runtime.notify("interaction.request", {
          sessionId: "native-new", requestId: "question-1", kind: "questions",
          questions: [{ id: "q1", question: "Continue?" }],
        });
      }
      await connection.send({ type: "session.can_stop_runtime", requestId: "stop-blocked", sessionId: "paseo-1" });
      await tick();
      assert.deepEqual(
        events.find((event) => "requestId" in event && event.requestId === "stop-blocked"),
        { type: "session.can_stop_runtime", requestId: "stop-blocked", sessionId: "paseo-1", canStop: false },
      );
      assert.equal(runtime.calls.some((call) => call.method === "session.can_stop_runtime"), false);
      assert.equal(runtime.closeCount, 0);
      await connection.close();
    });
  }

  for (const closing of ["session", "connection"] as const) {
    it(`never answers true when the ${closing} closes during the bridge query`, async () => {
      const queryEntered = deferred<void>();
      const queryResult = deferred<{ canStop: boolean }>();
      class ClosingBridge extends FakeBridge {
        override async request<Name extends keyof BridgeMethods>(method: Name, params: BridgeMethods[Name]["params"], timeoutMs?: number): Promise<BridgeMethods[Name]["result"]> {
          if (method === "session.can_stop_runtime") {
            queryEntered.resolve();
            return queryResult.promise as Promise<BridgeMethods[Name]["result"]>;
          }
          return super.request(method, params, timeoutMs);
        }
      }
      const { connection, events } = await setup(new ClosingBridge());
      await connection.send({ type: "session.can_stop_runtime", requestId: "stop-closing", sessionId: "paseo-1" });
      await queryEntered.promise;
      if (closing === "session") {
        await connection.send({ type: "session.close", requestId: "close-1", sessionId: "paseo-1" });
        await tick();
      } else {
        await connection.close();
      }
      queryResult.resolve({ canStop: true });
      await tick();
      await tick();
      const reply = events.find((event) => "requestId" in event && event.requestId === "stop-closing");
      if (closing === "session") {
        assert.deepEqual(reply, {
          type: "session.can_stop_runtime", requestId: "stop-closing", sessionId: "paseo-1", canStop: false,
        });
      } else {
        assert.equal(reply, undefined, "closed connections cannot publish a late safety response");
      }
      await connection.close();
    });
  }

  it("answers false when activity happens while the bridge safety query is in flight", async () => {
    const queryEntered = deferred<void>();
    const queryResult = deferred<{ canStop: boolean }>();
    class RacingBridge extends FakeBridge {
      override async request<Name extends keyof BridgeMethods>(method: Name, params: BridgeMethods[Name]["params"], timeoutMs?: number): Promise<BridgeMethods[Name]["result"]> {
        if (method === "session.can_stop_runtime") {
          queryEntered.resolve();
          return queryResult.promise as Promise<BridgeMethods[Name]["result"]>;
        }
        return super.request(method, params, timeoutMs);
      }
    }
    const runtime = new RacingBridge();
    const { connection, events } = await setup(runtime);

    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-race", sessionId: "paseo-1" });
    await queryEntered.promise;
    // A turn starts and completes before the bridge answers the older safety snapshot.
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: { clientMessageId: "c-race", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "quick" }] } },
    });
    await tick();
    await tick();
    queryResult.resolve({ canStop: true });
    await tick();
    await tick();

    assert.deepEqual(
      events.find((event) => "requestId" in event && event.requestId === "stop-race"),
      { type: "session.can_stop_runtime", requestId: "stop-race", sessionId: "paseo-1", canStop: false },
    );
    await connection.close();
  });

  it("reports request.failed for an unknown session, a bridge error or a malformed bridge result", async () => {
    class MalformedBridge extends FakeBridge {
      malformed = false;
      override async request<Name extends keyof BridgeMethods>(method: Name, params: BridgeMethods[Name]["params"], timeoutMs?: number): Promise<BridgeMethods[Name]["result"]> {
        if (method === "session.can_stop_runtime" && this.malformed) {
          return { canStop: "yes" } as unknown as BridgeMethods[Name]["result"];
        }
        return super.request(method, params, timeoutMs);
      }
    }
    const runtime = new MalformedBridge(new Set(["session.can_stop_runtime"]));
    const { connection, events } = await setup(runtime);

    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-missing", sessionId: "unknown" });
    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-error", sessionId: "paseo-1" });
    await tick();
    await tick();

    runtime.malformed = true;
    await connection.send({ type: "session.can_stop_runtime", requestId: "stop-bad", sessionId: "paseo-1" });
    await tick();
    await tick();

    for (const requestId of ["stop-missing", "stop-error", "stop-bad"]) {
      assert.ok(events.some((event) => event.type === "request.failed" && event.requestId === requestId), requestId);
    }
    assert.equal(events.some((event) => event.type === "session.can_stop_runtime"), false);
    await connection.close();
  });
});

describe("dsh provider question answers", () => {
  for (const host of ["header-only", "header and question text", "partial response"]) {
    it(`keeps same-header answers distinct on a ${host} host`, async () => {
      const bridge = new FakeBridge();
      const { connection, events } = await openSession(bridge, ["permission"]);
      try {
        bridge.notify("interaction.request", {
          sessionId: "native-new", requestId: "question-1", kind: "questions", questions: [
            { id: "one", header: "Check", question: "Which revision?" },
            { id: "two", header: "Check", question: "Which revision?" },
          ],
        });
        const permission = events.find((event) => event.type === "session.permission");
        const questions = permission?.request.input?.questions;
        assert.ok(Array.isArray(questions));
        assert.deepEqual(questions.map((q) => q && typeof q === "object" && "header" in q && q.header), ["Check (1)", "Check (2)"]);
        const answers: Record<string, string> = { "Check (2)": "v1" };
        if (host !== "partial response") answers["Check (1)"] = "main";
        if (host !== "header-only") answers["Which revision?"] = "v1";
        await connection.send({
          type: "session.permission", sessionId: "paseo-1", permissionId: "question-1",
          response: { behavior: "allow", updatedInput: { answers } },
        });
        await tick();
        assert.deepEqual(bridge.calls.find((call) => call.method === "interaction.respond")?.params, {
          requestId: "question-1", answers: [
            { id: "one", selected: [], ...(host !== "partial response" && { custom: "main" }) },
            { id: "two", selected: [], custom: "v1" },
          ],
        });
      } finally {
        await connection.close();
      }
    });
  }

  const cases: Array<{ name: string; question: QuestionItem; answer: string; expected: QuestionAnswer }> = [
    {
      name: "keeps a single selected label containing a comma",
      question: { id: "q1", header: "Choice", question: "Continue?", options: [{ label: "Yes, use HTTPS" }, { label: "No" }] },
      answer: "Yes, use HTTPS",
      expected: { id: "q1", selected: ["Yes, use HTTPS"] },
    },
    {
      name: "keeps an entire free-text answer containing commas",
      question: { id: "q1", question: "Which settings?" },
      answer: "Use 8080, keep TLS",
      expected: { id: "q1", selected: [], custom: "Use 8080, keep TLS" },
    },
    {
      name: "keeps an entire Other answer for a single-choice question",
      question: { id: "q1", question: "Which settings?", options: [{ label: "Default" }] },
      answer: "Use 8080, keep TLS",
      expected: { id: "q1", selected: [], custom: "Use 8080, keep TLS" },
    },
    {
      name: "decodes multiple selected labels in click order",
      question: { id: "q1", question: "Which colors?", multiSelect: true, options: [{ label: "Red" }, { label: "Blue" }] },
      answer: "Blue, Red",
      expected: { id: "q1", selected: ["Blue", "Red"] },
    },
    {
      name: "keeps a comma inside a multi-select label",
      question: { id: "q1", question: "Which settings?", multiSelect: true, options: [{ label: "Yes, use HTTPS" }, { label: "Keep 8080" }] },
      answer: "Yes, use HTTPS, Keep 8080",
      expected: { id: "q1", selected: ["Yes, use HTTPS", "Keep 8080"] },
    },
    {
      name: "preserves all custom text after selected labels",
      question: { id: "q1", question: "Which settings?", multiSelect: true, options: [{ label: "HTTPS" }] },
      answer: "HTTPS, Use 8080, keep TLS",
      expected: { id: "q1", selected: ["HTTPS"], custom: "Use 8080, keep TLS" },
    },
    {
      name: "matches the longest complete label before its prefix",
      question: { id: "q1", question: "Which settings?", multiSelect: true, options: [{ label: "Yes" }, { label: "Yes, use HTTPS" }] },
      answer: "Yes, use HTTPS",
      expected: { id: "q1", selected: ["Yes, use HTTPS"] },
    },
    {
      name: "keeps a multi-select Other answer without selected labels",
      question: { id: "q1", question: "Which settings?", multiSelect: true, options: [{ label: "HTTPS" }] },
      answer: "Use 8080, keep TLS",
      expected: { id: "q1", selected: [], custom: "Use 8080, keep TLS" },
    },
  ];
  for (const { name, question, answer, expected } of cases) {
    it(name, async () => {
      const discovery = new FakeBridge();
      const runtime = new FakeBridge();
      const provider = createDshProvider({ createBridge: async (launch) => launch ? runtime : discovery, detectDshVersion: noVersionWarning });
      const connection = await provider.connect({ versions: [1], capabilities: ["permission"] });
      try {
        await openTestSession(connection);
        runtime.notify("interaction.request", {
          sessionId: "native-new", requestId: "question-1", kind: "questions", questions: [question],
        });
        await connection.send({
          type: "session.permission", sessionId: "paseo-1", permissionId: "question-1",
          response: { behavior: "allow", updatedInput: { answers: { [question.header ?? question.id]: answer } } },
        });
        await tick();
        assert.deepEqual(runtime.calls.find((call) => call.method === "interaction.respond")?.params, {
          requestId: "question-1", answers: [expected],
        });
      } finally {
        await connection.close();
      }
    });
  }
});

describe("plan review permissions", () => {
  const planText = "# 计划\n\n- Create `hello.txt`\n\n```text\nhi\n```\n";
  const question: QuestionItem = {
    id: "review-plan", question: "Ready to implement?", detail: planText,
    options: [{ label: "Approve" }, { label: "Keep planning" }],
    intent: { kind: "plan-review", approve: "Approve" },
  };

  async function setup(questions: QuestionItem[] = [question]) {
    const discovery = new FakeBridge();
    const runtime = new FakeBridge(new Set(), true);
    const provider = createDshProvider({ createBridge: async (launch) => launch ? runtime : discovery, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: ["permission"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openTestSession(connection);
    runtime.notify("interaction.request", {
      sessionId: "native-new", requestId: "plan-review", kind: "questions", questions,
    });
    return { connection, runtime, events };
  }

  it("shows complete Markdown in the native plan permission with original labels", async () => {
    const localized: QuestionItem = {
      ...question,
      options: [{ label: "继续规划" }, { label: "批准" }],
      intent: { kind: "plan-review", approve: "批准" },
    };
    const { connection, events } = await setup([localized]);
    try {
      const permission = events.find((event) => event.type === "session.permission");
      assert.ok(permission?.type === "session.permission");
      assert.deepEqual(permission.request, {
        id: "plan-review", name: "exit_plan_mode", kind: "plan", title: question.question,
        input: { plan: planText }, detail: { type: "plan", text: planText }, metadata: { planText },
        actions: [
          { id: "approve-plan", label: "批准", behavior: "allow", variant: "primary", intent: "implement" },
          { id: "keep-planning", label: "继续规划", behavior: "deny", variant: "secondary", intent: "dismiss" },
        ],
      });
    } finally { await connection.close(); }
  });

  const responses: Array<{
    name: string;
    response: Extract<ProviderInput, { type: "session.permission" }>["response"];
    selected?: string;
  }> = [
    { name: "approves the original option", response: { behavior: "allow", selectedActionId: "approve-plan" }, selected: "Approve" },
    { name: "supports allow without an action id", response: { behavior: "allow" }, selected: "Approve" },
    { name: "keeps planning without cancelling or injecting the UI denial text", response: { behavior: "deny", selectedActionId: "keep-planning", message: "Denied by user" }, selected: "Keep planning" },
    { name: "lets interruption override the keep-planning button", response: { behavior: "deny", selectedActionId: "keep-planning", interrupt: true } },
    { name: "cancels an ordinary denial", response: { behavior: "deny" } },
    { name: "does not approve an unknown action", response: { behavior: "allow", selectedActionId: "unknown" } },
    { name: "does not approve an allow response with the deny action id", response: { behavior: "allow", selectedActionId: "keep-planning" } },
    { name: "does not approve a deny response with the approve action id", response: { behavior: "deny", selectedActionId: "approve-plan" } },
  ];
  for (const { name, response, selected } of responses) {
    it(name, async () => {
      const { connection, runtime, events } = await setup();
      try {
        const reply: Extract<ProviderInput, { type: "session.permission" }> = {
          type: "session.permission", sessionId: "paseo-1", permissionId: "plan-review", response,
        };
        await connection.send(reply);
        await tick();
        assert.deepEqual(runtime.calls.find((call) => call.method === "interaction.respond")?.params,
          selected
            ? { requestId: "plan-review", answers: [{ id: question.id, selected: [selected] }] }
            : { requestId: "plan-review", outcome: "rejected" });
        assert.equal(events.filter((event) => event.type === "session.permission_resolved").length, 1);
        // A late duplicate must not approve or settle a newer interaction.
        await connection.send(reply);
        await tick();
        assert.equal(runtime.calls.filter((call) => call.method === "interaction.respond").length, 1);
        assert.equal(events.filter((event) => event.type === "session.permission_resolved").length, 1);
      } finally { await connection.close(); }
    });
  }

  const fallbackCases = [
    { name: "ordinary questions", questions: [{ ...question, intent: undefined }] },
    { name: "missing Markdown", questions: [{ ...question, detail: undefined }] },
    { name: "blank Markdown", questions: [{ ...question, detail: "  \n" }] },
    { name: "multiple questions", questions: [question, { id: "other", question: "Other?" }] },
    { name: "multiple selections", questions: [{ ...question, multiSelect: true }] },
    { name: "an absent approval label", questions: [{ ...question, intent: { kind: "plan-review" as const, approve: "Wrong" } }] },
    { name: "duplicate labels", questions: [{ ...question, options: [{ label: "Approve" }, { label: "Approve" }] }] },
    { name: "an empty option", questions: [{ ...question, options: [{ label: "Approve" }, { label: " " }] }] },
    { name: "more than two choices", questions: [{ ...question, options: [...question.options!, { label: "Other" }] }] },
  ];
  for (const { name, questions } of fallbackCases) {
    it(`preserves the generic question UI for ${name}`, async () => {
      const { connection, runtime, events } = await setup(questions);
      try {
        const permission = events.find((event) => event.type === "session.permission");
        assert.ok(permission?.type === "session.permission");
        assert.equal(permission.request.kind, "question");
        assert.equal((permission.request.input?.questions as unknown[])?.length, questions.length);
        const answers = Object.fromEntries(questions.map((item) => [item.header ?? item.id, "Use 8080, keep TLS"]));
        await connection.send({ type: "session.permission", sessionId: "paseo-1", permissionId: "plan-review", response: { behavior: "allow", updatedInput: { answers } } });
        await tick();
        assert.deepEqual(runtime.calls.find((call) => call.method === "interaction.respond")?.params, {
          requestId: "plan-review", answers: questions.map((item) => ({ id: item.id, selected: [], custom: "Use 8080, keep TLS" })),
        });
      } finally { await connection.close(); }
    });
  }
});

describe("dsh provider model catalog and fallback", () => {
  it("maps listed catalog models and the advertised default id", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.catalog.models = [{
      id: "account/chat",
      provider: "account",
      model: "chat",
      name: "Chat",
      providerName: "Account",
      reasoningEfforts: [{ id: "off", name: "Off" }, { id: "high", name: "High" }],
      defaultEffort: "high",
    }];
    bridge.initialized.catalog.defaultModel = { provider: "account", model: "chat" };
    bridge.initialized.catalog.defaultModelFallback = true;
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({ type: "catalog", requestId: "cat-1" });
    await tick();
    const catalog = events.find((event) => event.type === "catalog" && event.requestId === "cat-1");
    assert.ok(catalog?.type === "catalog");
    assert.deepEqual(catalog.catalog.models.map((model) => model.id), ["account/chat"]);
    assert.equal(catalog.catalog.defaultModel, "account/chat");
    const model = catalog.catalog.models[0]!;
    assert.match(model.description!, /configured default is unavailable/);
    assert.equal(model.defaultThinkingOptionId, "high");
    assert.deepEqual(model.thinkingOptions?.map(option => option.isDefault), [false, true]);
    await connection.close();
  });

  it("reopens a catalog-only bridge when the import revision changes and keeps sessions alive", async () => {
    const initial = new FakeBridge();
    const refreshed = new FakeBridge();
    refreshed.initialized.catalog.models = [{
      id: "imported/model", provider: "imported", model: "model",
      name: "Imported", providerName: "Imported",
    }];
    let revision = 0;
    let opens = 0;
    let failOpen = false;
    const provider = createDshProvider({
      createBridge: async (_launch, discovery) => {
        assert.equal(discovery, true);
        opens++;
        if (failOpen) throw new Error("temporary discovery failure");
        return revision === 0 ? initial : refreshed;
      },
      catalogRevision: () => revision,
      detectDshVersion: noVersionWarning,
    });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const readCatalog = async (requestId: string) => {
      await connection.send({ type: "catalog", requestId });
      await tick();
      const event = events.findLast((item) => item.type === "catalog" && item.requestId === requestId);
      if (event?.type === "catalog") return { models: event.catalog.models.map((model) => model.id) };
      const failed = events.findLast((item) => item.type === "request.failed" && item.requestId === requestId);
      assert.ok(failed?.type === "request.failed");
      return { error: failed.error.message };
    };
    assert.deepEqual(await readCatalog("cat-1"), { models: ["deepseek/chat"] });
    assert.equal(opens, 1, "unchanged revisions reuse the first discovery bridge");
    revision = 1;
    assert.deepEqual(await readCatalog("cat-2"), { models: ["imported/model"] });
    assert.equal(opens, 2);
    assert.equal(refreshed.closeCount, 1, "the refreshed discovery catalog releases its temporary bridge");
    assert.equal(initial.closeCount, 0);
    revision = 2;
    failOpen = true;
    assert.match((await readCatalog("cat-3")).error ?? "", /temporary discovery failure/);
    failOpen = false;
    assert.deepEqual(await readCatalog("cat-4"), { models: ["imported/model"] });
    assert.equal(opens, 4, "a later revision retries after a temporary discovery failure");
    await connection.close();
    assert.equal(initial.closeCount, 1);
  });

  it("reports the import revision in the catalog cache key", async () => {
    let revision = 0;
    const provider = createDshProvider({
      createBridge: async () => new FakeBridge(),
      catalogRevision: () => revision,
      detectDshVersion: noVersionWarning,
    });
    const first = await provider.getCatalogCacheKey!({ scope: "global" });
    revision = 1;
    const second = await provider.getCatalogCacheKey!({ scope: "global" });
    assert.notEqual(first, second);
  });

  it("falls back to an advertised model and drops an unsupported effort for unknown ids", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.catalog.models = [{
      id: "account/chat",
      provider: "account",
      model: "chat",
      name: "Chat",
      providerName: "Account",
      reasoningEfforts: [{ id: "low", name: "Low" }],
    }];
    bridge.initialized.catalog.defaultModel = { provider: "account", model: "chat" };
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.configure"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-fallback",
      sessionId: "paseo-1",
      config: {
        cwd: "/repo",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
        model: "ghost/old",
        thinkingOption: "high",
      },
      history: "skip",
    });
    await tick();
    assert.deepEqual(
      (bridge.calls.find((call) => call.method === "session.open")?.params as { model?: unknown }).model,
      { provider: "account", model: "chat" },
    );
    const openedConfig = events.findLast((event) => event.type === "session.config");
    assert.equal(
      openedConfig?.type === "session.config" ? openedConfig.config.thinkingOption : undefined,
      undefined,
    );
    await connection.send({
      type: "session.configure",
      requestId: "cfg-fallback",
      sessionId: "paseo-1",
      changes: { model: "ghost/old", thinkingOption: "high" },
    });
    await tick();
    assert.deepEqual(
      (bridge.calls.find((call) => call.method === "session.configure")?.params as { model?: unknown }).model,
      { provider: "account", model: "chat" },
    );
    const configured = events.findLast((event) => event.type === "session.config");
    assert.equal(
      configured?.type === "session.config" ? configured.config.thinkingOption : undefined,
      undefined,
    );

    await connection.send({
      type: "session.configure",
      requestId: "cfg-supported",
      sessionId: "paseo-1",
      changes: { model: "account/chat", thinkingOption: "low" },
    });
    await tick();
    assert.deepEqual(
      (bridge.calls.filter((call) => call.method === "session.configure").at(-1)?.params as { model?: unknown }).model,
      { provider: "account", model: "chat", reasoningEffort: "low" },
    );
    await connection.send({
      type: "session.configure",
      requestId: "cfg-fallback-supported",
      sessionId: "paseo-1",
      changes: { model: "ghost/old", thinkingOption: "low" },
    });
    await tick();
    assert.deepEqual(
      (bridge.calls.filter((call) => call.method === "session.configure").at(-1)?.params as { model?: unknown }).model,
      { provider: "account", model: "chat", reasoningEffort: "low" },
    );
    await connection.close();
  });

  for (const model of [undefined, "account/small"]) {
    it(`keeps the profile effort when Paseo ${model ? "fills" : "omits"} the default ID`, async () => {
      const bridge = new FakeBridge();
      bridge.initialized.catalog.models = [{
        id: "account/small",
        provider: "account",
        model: "small",
        name: "Small",
        providerName: "Account",
        reasoningEfforts: [{ id: "high", name: "High" }],
      }];
      bridge.initialized.catalog.defaultModel = { provider: "account", model: "small", reasoningEffort: "high" };
      const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
      const connection = await provider.connect({ versions: [1], capabilities: ["session.configure"] });
      connection.onEvent(() => {});
      await connection.send({
        type: "session.open",
        requestId: "open-default-effort",
        sessionId: "paseo-1",
        config: { model, cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await tick();
      assert.deepEqual(
        (bridge.calls.find((call) => call.method === "session.open")?.params as { model?: unknown }).model,
        { provider: "account", model: "small", reasoningEffort: "high" },
      );
      await connection.send({
        type: "session.configure", requestId: "clear-effort", sessionId: "paseo-1",
        changes: { thinkingOption: null },
      });
      await tick();
      const configured = bridge.calls.find(call => call.method === "session.configure");
      assert.deepEqual((configured?.params as { model?: unknown }).model, { provider: "account", model: "small" });
      await connection.close();
    });
  }

  it("does not carry the previous model's effort across a model-only switch", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.catalog.defaultModel = { provider: "deepseek", model: "chat", reasoningEffort: "high" };
    bridge.initialized.catalog.models.push({
      id: "account/fast", provider: "account", model: "fast", name: "Fast", providerName: "Account",
      reasoningEfforts: [{ id: "off", name: "Off" }],
    });
    const { connection } = await openSession(bridge);
    await connection.send({
      type: "session.configure", requestId: "switch", sessionId: "paseo-1", changes: { model: "account/fast" },
    });
    await tick();
    const configured = bridge.calls.find(call => call.method === "session.configure");
    assert.deepEqual((configured?.params as { model?: unknown }).model, { provider: "account", model: "fast" });
    await connection.close();
  });

  it("reports the configured effort returned by DSH even when DSH omits the requested effort", async () => {
    const bridge = new FakeBridge();
    const { connection, events } = await openSession(bridge);
    // The fake bridge returns no explicit effort, like an adapter resolving its own default.
    await connection.send({
      type: "session.configure", requestId: "effort", sessionId: "paseo-1", changes: { thinkingOption: "high" },
    });
    await tick();
    const configured = events.findLast(event => event.type === "session.config");
    assert.ok(configured?.type === "session.config");
    assert.equal(configured.config.thinkingOption, undefined);
    await connection.close();
  });

  it("preserves an unlisted resumed model when changing only its reasoning effort", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.catalog.models = [{
      id: "account/chat",
      provider: "account",
      model: "chat",
      name: "Chat",
      providerName: "Account",
    }];
    bridge.initialized.catalog.defaultModel = { provider: "legacy", model: "retired" };
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.persistence", "session.configure"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-resumed",
      sessionId: "paseo-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true, model: "account/chat", thinkingOption: "high" },
      persistence: { version: 1, data: { dshSessionId: "native-old" } },
      history: "replay",
    });
    await tick();
    await tick();
    const opened = events.find((event) => event.type === "session.opened");
    assert.ok(opened?.type === "session.opened");
    const config = events.findLast((event) => event.type === "session.config");
    assert.equal(config?.type === "session.config" ? config.config.model : undefined, "legacy/retired");
    assert.equal(config?.config.thinkingOption, undefined);
    await connection.send({
      type: "session.configure",
      requestId: "cfg-effort",
      sessionId: "paseo-1",
      changes: { thinkingOption: "low" },
    });
    await tick();
    assert.deepEqual(bridge.calls.find((call) => call.method === "session.configure")?.params, {
      sessionId: "native-old",
      model: { provider: "legacy", model: "retired", reasoningEffort: "low" },
    });
    await connection.close();
  });

  it("does not send an unlisted default model when the advertised catalog is empty", async () => {
    const bridge = new FakeBridge();
    bridge.initialized.catalog.models = [];
    bridge.initialized.catalog.defaultModel = { provider: "ghost", model: "ghost-model" };
    const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
    connection.onEvent(() => {});
    await connection.send({
      type: "session.open",
      requestId: "open-empty",
      sessionId: "paseo-empty",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await tick();
    const params = bridge.calls.find((call) => call.method === "session.open")?.params as { model?: unknown };
    assert.equal(params.model, undefined);
    assert.equal("model" in params, false);
    await connection.close();
  });
});

describe("dsh catalog cache key", () => {
  const keyFor = (configured: { executable?: string; profile?: string }, request: Parameters<NonNullable<ReturnType<typeof createDshProvider>["getCatalogCacheKey"]>>[0] = { scope: "global" }) =>
    createDshProvider({
      configured: () => configured,
      createBridge: async () => {
        throw new Error("the cache key must not launch a bridge");
      },
    }).getCatalogCacheKey!(request);

  it("changes with the effective profile", async () => {
    assert.notEqual(await keyFor({ profile: "a" }), await keyFor({ profile: "b" }));
    assert.equal(await keyFor({}), await keyFor({ profile: DEFAULT_PROFILE }));
  });

  it("changes with the effective executable, including Paseo's launch when none is configured", async () => {
    assert.notEqual(await keyFor({ executable: "/a/dsh" }), await keyFor({ executable: "/b/dsh" }));
    const launch = (command: string) => ({ scope: "global" as const, launch: { command, args: [], env: {} } });
    assert.notEqual(await keyFor({}, launch("/p/dsh")), await keyFor({}, launch("/q/dsh")));
    assert.equal(await keyFor({ executable: "/a/dsh" }, launch("/p/dsh")), await keyFor({ executable: "/a/dsh" }, launch("/q/dsh")));
  });

  it("changes with the DSH home that holds the same profile name", async () => {
    const launch = (home: string) => ({ scope: "global" as const, launch: { command: "dsh", args: [], env: { DSH_HOME: home } } });
    assert.notEqual(await keyFor({}, launch("/first")), await keyFor({}, launch("/second")));
  });

  it("observes the latest launch on every cache-key lookup", async () => {
    const seen: unknown[] = [];
    const provider = createDshProvider({
      observeLaunch: (launch) => { seen.push(launch); },
      createBridge: async () => { throw new Error("cache lookup must not create a bridge"); },
    });
    const first = { command: "dsh", args: [], env: { DSH_HOME: "/first" } };
    const second = { ...first, env: { DSH_HOME: "/second" } };
    const firstKey = await provider.getCatalogCacheKey!({ scope: "global", launch: first });
    const secondKey = await provider.getCatalogCacheKey!({ scope: "global", launch: second });
    assert.deepEqual(seen, [first, second]);
    assert.notEqual(firstKey, secondKey);
  });

  it("reads the configuration against the request launch", async () => {
    const seen: unknown[] = [];
    const provider = createDshProvider({
      configured: (launch) => { seen.push(launch); return {}; },
      detectDshVersion: async () => "0.4.0",
      createBridge: async () => { throw new Error("discovery must not create a bridge"); },
    });
    const launch = { command: "dsh", args: [], env: { DSH_HOME: "/launch-home" } };
    await provider.getCatalogCacheKey!({ scope: "global", launch });
    await provider.status!({ launch });
    assert.deepEqual(seen, [{ providerLaunch: launch }, { providerLaunch: launch }]);
  });

  it("keeps global and per-workspace discovery apart", async () => {
    const keys = new Set([
      await keyFor({}),
      await keyFor({}, { scope: "workspace", cwd: "/w1" }),
      await keyFor({}, { scope: "workspace", cwd: "/w2" }),
    ]);
    assert.equal(keys.size, 3);
  });
});

describe("dsh provider status", () => {
  const probe = (version: string, seen: string[] = []) => async (executable: string, options?: { args?: readonly string[] }): Promise<string> => {
    seen.push([executable, ...(options?.args ?? [])].join(" "));
    return version;
  };
  const noBridge = async (): Promise<DshBridge> => {
    throw new Error("status() must not launch a bridge");
  };
  const statusFor = (
    executable: string | undefined,
    detect: Parameters<typeof createDshProvider>[0]["detectDshVersion"],
    launch?: { command: string; args: string[]; env: Record<string, string> },
    startupTimeoutMs?: number,
  ) => createDshProvider({ configured: () => ({ executable, startupTimeoutMs }), createBridge: noBridge, detectDshVersion: detect }).status!({ launch });

  it("declares dsh as the default command", () => {
    assert.deepEqual(createDshProvider({ createBridge: noBridge }).command, ["dsh"]);
  });

  it("reports the default startup timeout when dsh is on the plugin's line", async () => {
    const seen: string[] = [];
    assert.deepEqual(await statusFor("/opt/dsh", probe(PLUGIN_VERSION, seen)), {
      available: true,
      diagnostic: "Bridge startup timeout: 15s (default)",
    });
    assert.deepEqual(seen, ["/opt/dsh"]);
  });

  it("reports a saved startup timeout instead of the default", async () => {
    for (const [timeoutMs, diagnostic] of [
      [15_000, "Bridge startup timeout: 15s (plugin setting)"],
      [300_000, "Bridge startup timeout: 300s (plugin setting)"],
    ] as const) {
      assert.deepEqual(await statusFor("/opt/dsh", probe(PLUGIN_VERSION), undefined, timeoutMs), {
        available: true,
        diagnostic,
      });
    }
  });

  it("probes the same executable connect would use: override, then launch, then dsh", async () => {
    const launch = { command: "/paseo/dsh", args: ["--flag"], env: { A: "1" } };
    const seen: string[] = [];
    await statusFor("/env/dsh", probe(PLUGIN_VERSION, seen), launch);
    await statusFor(undefined, probe(PLUGIN_VERSION, seen), launch);
    await statusFor(undefined, probe(PLUGIN_VERSION, seen));
    assert.deepEqual(seen, ["/env/dsh", "/paseo/dsh --flag", "dsh"]);
  });

  it("passes the daemon-owned launch environment to the probe", async () => {
    let env: unknown;
    await statusFor(undefined, async (_exe, options) => {
      env = options?.env;
      return PLUGIN_VERSION;
    }, { command: "/p/dsh", args: [], env: { HOME: "/h" } });
    assert.deepEqual(env, { HOME: "/h" });
  });

  it("is unavailable with a diagnostic naming the executable and both override paths", async () => {
    const status = await statusFor("/opt/missing-dsh", probe(""));
    assert.equal(status.available, false);
    const lines = (status.diagnostic ?? "").split("\n");
    assert.match(lines[0]!, /^Could not run "\/opt\/missing-dsh --version"/);
    assert.match(lines[0]!, /agents\.providers\.dsh-pi\.command/);
    assert.match(lines[0]!, /PASEO_DSH_EXECUTABLE/);
    assert.match(lines[0]!, /plugin settings/);
    assert.equal(lines[1], "  Bridge startup timeout: 15s (default)");
    assert.equal(lines.length, 2);
  });

  it("is unavailable when the version probe rejects", async () => {
    const status = await statusFor(undefined, async () => {
      throw new Error("spawn failed");
    });
    assert.equal(status.available, false);
  });

  it("stays available with the line-mismatch warning for another major.minor line", async () => {
    const status = await statusFor(undefined, probe("9.9.0"));
    assert.equal(status.available, true);
    const warning = versionWarningMessage("mismatch", PLUGIN_VERSION, "9.9.0");
    assert.equal(status.diagnostic, `${warning}\nBridge startup timeout: 15s (default)`);
  });

  it("hands Paseo's launch to every bridge it creates", async () => {
    const launches: unknown[] = [];
    const provider = createDshProvider({
      createBridge: async (launch) => {
        launches.push(launch?.providerLaunch);
        return new FakeBridge();
      },
      detectDshVersion: noVersionWarning,
    });
    const launch = { command: "/paseo/dsh", args: [], env: {} };
    await provider.connect({ launch, versions: [1], capabilities: [] });
    assert.deepEqual(launches, [launch]);
  });
});

test("a tool result image becomes an assistant message with an encoded file link", async () => {
  const imagePath = process.platform === "win32"
    ? "\\\\server\\share\\shot #1.png"
    : "/cache/images/shot #1.png";
  const imageUrl = process.platform === "win32"
    ? "file://server/share/shot%20%231.png"
    : "file:///cache/images/shot%20%231.png";
  const bridge = new FakeBridge();
  const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-1",
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await tick();

  bridge.notify("session.event", {
    sessionId: "native-new",
    event: { type: "tool/result", seq: 30, time: 4, data: { turn: 1, step: 1, message: { role: "tool", content: [] } } },
    images: [{ index: 2, status: "ready", path: imagePath, name: "shot.png" }],
  });
  await tick();

  const images = events.filter(
    (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
      event.type === "timeline.item" && event.item.id === "tool-image:30:2",
  );
  assert.equal(images.length, 1);
  const item = images[0]!.item;
  assert.equal(item.type, "assistant_message");
  if (item.type !== "assistant_message") return;
  assert.equal(item.messageId, "tool-image:30:2");
  // The text is a standalone paragraph, so it has leading newlines.
  assert.ok(item.text.includes(`![shot.png](${imageUrl})`));
  await connection.close();
});

test("a tool result without images adds no assistant message", async () => {
  const bridge = new FakeBridge();
  const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-1",
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await tick();

  bridge.notify("session.event", {
    sessionId: "native-new",
    event: { type: "tool/result", seq: 31, time: 5, data: { turn: 1, step: 1, message: { role: "tool", content: [] } } },
    images: [],
  });
  await tick();

  assert.equal(
    events.filter((event) => event.type === "timeline.item" && event.item.id.startsWith("tool-image:31")).length,
    0,
  );
  await connection.close();
});

test("replaying a resumed session emits tool-result images from historical events", async () => {
  class ReplayImageBridge extends FakeBridge {
    override async request<Name extends keyof BridgeMethods>(
      method: Name,
      params: BridgeMethods[Name]["params"],
      timeoutMs?: number,
    ): Promise<BridgeMethods[Name]["result"]> {
      if (method === "session.open") {
        const open = params as BridgeMethods["session.open"]["params"];
        return {
          sessionId: open.sessionId ?? "native-resumed",
          cwd: open.cwd,
          model: this.initialized.catalog.defaultModel,
          preset: "default",
          permissionPreset: open.permissionPreset ?? "read-only",
          events: [
            {
              type: "tool/call",
              seq: 40,
              time: 4,
              data: { callId: "call-1", name: "read_image", arguments: JSON.stringify({ file_path: "/repo/shot.png" }) },
            },
            {
              type: "tool/result",
              seq: 41,
              time: 5,
              data: {
                turn: 1,
                step: 1,
                message: {
                  role: "tool",
                  toolCallId: "call-1",
                  content: [{ type: "text", text: "<type>image</type>" }],
                },
              },
              images: [{ index: 1, status: "ready", path: "/cache/images/replayed.png", name: "shot.png" }],
            },
          ],
        } as BridgeMethods[Name]["result"];
      }
      return super.request(method, params, timeoutMs);
    }
  }

  const bridge = new ReplayImageBridge();
  const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-replay",
    sessionId: "paseo-replay",
    persistence: { version: 1, data: { dshSessionId: "native-resumed" } },
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "replay",
  });
  await tick();
  await tick();

  const imageItems = events.filter(
    (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
      event.type === "timeline.item" && event.item.id === "tool-image:41:1",
  );
  assert.equal(imageItems.length, 1);
  const item = imageItems[0]!.item;
  assert.equal(item.type, "assistant_message");
  if (item.type === "assistant_message") {
    assert.equal(item.messageId, "tool-image:41:1");
    assert.ok(item.text.includes("![shot.png](file:///cache/images/replayed.png)"));
  }
  await connection.close();
});

test("streams live subagent sessions and correlates parent sub_agent tool calls", async () => {
  const bridge = new FakeBridge();
  const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
  const connection = await provider.connect({
    versions: [1],
    capabilities: [
      "prompt.message",
      "session.persistence",
      "session.subsession",
      "session.can_stop_runtime",
    ],
  });
  assert.ok(connection.capabilities.includes("session.subsession"));

  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-sub",
    sessionId: "paseo-root",
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await tick();
  await tick();

  // Parent emits subagent tool/call
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "tool/call",
      seq: 1,
      time: 10,
      data: {
        callId: "call-sub-1",
        name: "subagent",
        arguments: JSON.stringify({
          description: "Audit auth module",
          prompt: "Inspect server/auth.ts and summarize findings",
          agent_preset: "explore",
        }),
      },
    },
    images: [],
  });

  // Bridge announces child session creation followed by setup() descriptor
  bridge.notify("session.child", {
    sessionId: "native-child-1",
    parentSessionId: "native-new",
    cwd: "/repo",
  });
  bridge.notify("session.event", {
    sessionId: "native-child-1",
    event: {
      type: "agent-preset/selected",
      seq: 0,
      time: 11,
      data: { agentPreset: "explore" },
    },
    images: [],
  });
  bridge.notify("session.event", {
    sessionId: "native-child-1",
    event: {
      type: "subagent/descriptor",
      seq: 1,
      time: 12,
      data: { version: 3, mode: "continuable", provider: "spawn", label: "Audit auth module" },
    },
    images: [],
  });

  // Child starts turn and streams assistant text
  bridge.notify("session.event", {
    sessionId: "native-child-1",
    event: {
      type: "user/message",
      seq: 2,
      time: 13,
      data: {
        id: "child-u-1",
        source: { kind: "user" },
        content: [
          { type: "text", text: "Inspect server/auth.ts and summarize findings" },
          {
            type: "text",
            text: 'Your parent agent id is "native-new". Before you finish, send your result to that agent with send_message({ agent_id: "native-new", message: "<final summary>" }).',
          },
        ],
      },
    },
    images: [],
  });

  const childOpened = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
      event.type === "session.opened" && event.sessionId === "native-child-1",
  );
  assert.ok(childOpened);
  assert.equal(childOpened.parentSessionId, "paseo-root");
  assert.equal(childOpened.restoration, "parent");
  assert.deepEqual(childOpened.capabilities, []);
  assert.equal(childOpened.title, "explore");
  assert.equal(childOpened.description, "Audit auth module");
  assert.equal(childOpened.toolCallId, "call-sub-1");
  bridge.notify("session.event", {
    sessionId: "native-child-1",
    event: { type: "turn/start", seq: 3, time: 14, data: { turn: 1 } },
    images: [],
  });
  bridge.notify("session.stream", {
    sessionId: "native-child-1",
    frame: {
      type: "chunk",
      attemptId: "c-a1",
      revision: 1,
      index: 0,
      time: 15,
      chunk: { type: "text-delta", index: 0, text: "Auth module looks clean." },
    },
  });

  // While child turn is active, session.can_stop_runtime returns canStop: false
  await connection.send({
    type: "session.can_stop_runtime",
    requestId: "stop-while-child-active",
    sessionId: "paseo-root",
  });
  await tick();
  const stopCheck = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.can_stop_runtime" }> =>
      event.type === "session.can_stop_runtime" && event.requestId === "stop-while-child-active",
  );
  assert.equal(stopCheck?.canStop, false);

  bridge.notify("session.event", {
    sessionId: "native-child-1",
    event: { type: "turn/end", seq: 4, time: 16, data: { turn: 1 } },
    images: [],
  });

  const childTurns = events.filter(
    (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
      event.type === "session.turn" && event.sessionId === "native-child-1",
  );
  assert.deepEqual(
    childTurns.map((turn) => turn.state),
    ["started", "completed"],
  );

  const childTimeline = events.filter(
    (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
      event.type === "timeline.item" && event.sessionId === "native-child-1",
  );
  assert.equal(childTimeline.length, 2);
  assert.equal(childTimeline[0]?.item.type, "user_message");
  if (childTimeline[0]?.item.type === "user_message") {
    assert.equal(childTimeline[0].item.text, "Inspect server/auth.ts and summarize findings");
  }
  assert.equal(childTimeline[1]?.item.type, "assistant_message");
  if (childTimeline[1]?.item.type === "assistant_message") {
    assert.equal(childTimeline[1].item.text, "Auth module looks clean.");
  }

  await connection.close();
});

test("replays historical subagent sessions on session.open and degrades when session.subsession is not negotiated", async () => {
  class ReplaySubagentBridge extends FakeBridge {
    override async request<Name extends keyof BridgeMethods>(
      method: Name,
      params: BridgeMethods[Name]["params"],
      timeoutMs?: number,
    ): Promise<BridgeMethods[Name]["result"]> {
      if (method === "session.open") {
        const open = params as BridgeMethods["session.open"]["params"];
        return {
          sessionId: open.sessionId ?? "native-root",
          cwd: open.cwd,
          model: this.initialized.catalog.defaultModel,
          preset: "default",
          permissionPreset: "read-only",
          events: [
            {
              type: "tool/call",
              seq: 1,
              time: 10,
              data: {
                callId: "call-hist-1",
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Check routes",
                  prompt: "Inspect routes.ts",
                  agent_preset: "explore",
                }),
              },
            },
            {
              type: "subagent/catalog",
              seq: 2,
              time: 11,
              data: {
                version: 0,
                childId: "child-hist-1",
                childCreatedAt: 11,
                mode: "continuable",
                label: "Check routes",
              },
            },
            {
              type: "tool/result",
              seq: 3,
              time: 12,
              data: {
                message: {
                  role: "tool",
                  toolCallId: "call-hist-1",
                  content: [{ type: "text", text: "started subagent child-hist-1" }],
                },
              },
            },
          ],
          subagents: [
            {
              sessionId: "child-hist-1",
              parentSessionId: "native-root",
              cwd: "/repo",
              agentPreset: "explore",
              label: "Check routes",
              provider: "spawn",
              events: [
                { type: "turn/start", seq: 0, time: 11, data: { turn: 1 } },
                {
                  type: "assistant/message",
                  seq: 1,
                  time: 12,
                  data: {
                    turn: 1,
                    step: 1,
                    message: { id: "m-1", content: [{ type: "text", text: "Routes verified." }] },
                  },
                },
                { type: "turn/end", seq: 2, time: 13, data: { turn: 1 } },
              ],
            },
          ],
        } as BridgeMethods[Name]["result"];
      }
      return super.request(method, params, timeoutMs);
    }
  }

  // 1. With session.subsession negotiated
  const bridgeWithSub = new ReplaySubagentBridge();
  const providerWithSub = createDshProvider({
    createBridge: async () => bridgeWithSub,
    detectDshVersion: noVersionWarning,
  });
  const connWithSub = await providerWithSub.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const eventsWithSub: ProviderEvent[] = [];
  connWithSub.onEvent((event) => eventsWithSub.push(event));
  await connWithSub.send({
    type: "session.open",
    requestId: "open-with-sub",
    sessionId: "paseo-with-sub",
    persistence: { version: 1, data: { dshSessionId: "native-root" } },
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "replay",
  });
  await tick();
  await tick();

  const childOpened = eventsWithSub.find(
    (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
      event.type === "session.opened" && event.sessionId === "child-hist-1",
  );
  assert.ok(childOpened);
  assert.equal(childOpened.parentSessionId, "paseo-with-sub");
  assert.equal(childOpened.toolCallId, "call-hist-1");
  assert.equal(childOpened.title, "explore");
  assert.equal(childOpened.description, "Check routes");

  const childTurn = eventsWithSub.find(
    (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
      event.type === "session.turn" && event.sessionId === "child-hist-1",
  );
  assert.equal(childTurn?.state, "completed");
  await connWithSub.close();

  // 2. Without session.subsession negotiated (graceful fallback)
  const bridgeWithoutSub = new ReplaySubagentBridge();
  const providerWithoutSub = createDshProvider({
    createBridge: async () => bridgeWithoutSub,
    detectDshVersion: noVersionWarning,
  });
  const connWithoutSub = await providerWithoutSub.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const eventsWithoutSub: ProviderEvent[] = [];
  connWithoutSub.onEvent((event) => eventsWithoutSub.push(event));
  await connWithoutSub.send({
    type: "session.open",
    requestId: "open-without-sub",
    sessionId: "paseo-without-sub",
    persistence: { version: 1, data: { dshSessionId: "native-root" } },
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "replay",
  });
  await tick();
  await tick();

  assert.equal(
    eventsWithoutSub.some(
      (event) => "sessionId" in event && event.sessionId === "child-hist-1",
    ),
    false,
  );
  const parentToolCalls = eventsWithoutSub.filter(
    (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
      event.type === "timeline.item" &&
      event.sessionId === "paseo-without-sub" &&
      event.item.type === "tool_call",
  );
  assert.equal(parentToolCalls.length, 2);
  await connWithoutSub.close();
});

test("disambiguates parallel same-description subagents, ignores pre-admission rollback and external catalog entries, and fails running child tools on turn error", async () => {
  const bridge = new FakeBridge();
  const provider = createDshProvider({
    createBridge: async () => bridge,
    detectDshVersion: noVersionWarning,
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-root",
    config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await tick();
  await tick();

  // 1. Subagent startup fails after descriptor and before admission: must not emit session.opened
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "tool/call",
      seq: 1,
      time: 1000,
      data: {
        callId: "call-rollback",
        name: "subagent",
        arguments: JSON.stringify({ description: "Fail before admission", prompt: "Work" }),
      },
    },
    images: [],
  });
  bridge.notify("session.child", {
    sessionId: "child-rollback",
    parentSessionId: "native-new",
    cwd: "/repo",
  });
  bridge.notify("session.event", {
    sessionId: "child-rollback",
    event: {
      type: "subagent/descriptor",
      seq: 0,
      time: 1001,
      data: { version: 3, mode: "continuable", provider: "spawn", label: "Fail before admission" },
    },
    images: [],
  });
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "tool/result",
      seq: 2,
      time: 1002,
      data: {
        message: {
          toolCallId: "call-rollback",
          isError: true,
          content: [{ type: "text", text: "cwd does not exist" }],
        },
      },
    },
    images: [],
  });
  assert.equal(
    events.some(
      (event) => event.type === "session.opened" && event.sessionId === "child-rollback",
    ),
    false,
  );

  // 2. External catalog entry: must not emit local child session.opened
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "subagent/catalog",
      seq: 3,
      time: 1003,
      data: { version: 3, childId: "child-external", mode: "external", label: "External worker" },
    },
    images: [],
  });
  assert.equal(
    events.some(
      (event) => event.type === "session.opened" && event.sessionId === "child-external",
    ),
    false,
  );

  // 3. Two parallel subagent calls with identical descriptions where child-b starts before child-a
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "tool/call",
      seq: 4,
      time: 1004,
      data: {
        callId: "call-a",
        name: "subagent",
        arguments: JSON.stringify({ description: "Same description", prompt: "Task A" }),
      },
    },
    images: [],
  });
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "tool/call",
      seq: 5,
      time: 1005,
      data: {
        callId: "call-b",
        name: "subagent",
        arguments: JSON.stringify({ description: "Same description", prompt: "Task B" }),
      },
    },
    images: [],
  });

  bridge.notify("session.child", {
    sessionId: "child-b",
    parentSessionId: "native-new",
    cwd: "/repo",
  });
  bridge.notify("session.event", {
    sessionId: "child-b",
    event: {
      type: "subagent/descriptor",
      seq: 0,
      time: 1006,
      data: { version: 3, mode: "continuable", provider: "spawn", label: "Same description" },
    },
    images: [],
  });
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "subagent/catalog",
      seq: 6,
      time: 1007,
      data: { version: 3, childId: "child-b", mode: "continuable", label: "Same description" },
    },
    images: [],
  });
  bridge.notify("session.event", {
    sessionId: "child-b",
    event: { type: "turn/start", seq: 1, time: 1008, data: { turn: 0 } },
    images: [],
  });
  // Authoritative tool/result for call-b arrives first
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "tool/result",
      seq: 7,
      time: 1009,
      data: {
        message: {
          toolCallId: "call-b",
          content: [{ type: "text", text: "started subagent child-b" }],
        },
      },
    },
    images: [],
  });

  bridge.notify("session.child", {
    sessionId: "child-a",
    parentSessionId: "native-new",
    cwd: "/repo",
  });
  bridge.notify("session.event", {
    sessionId: "child-a",
    event: {
      type: "subagent/descriptor",
      seq: 0,
      time: 1010,
      data: { version: 3, mode: "continuable", provider: "spawn", label: "Same description" },
    },
    images: [],
  });
  bridge.notify("session.event", {
    sessionId: "native-new",
    event: {
      type: "subagent/catalog",
      seq: 8,
      time: 1011,
      data: { version: 3, childId: "child-a", mode: "continuable", label: "Same description" },
    },
    images: [],
  });

  const openedB = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
      event.type === "session.opened" && event.sessionId === "child-b",
  );
  const openedA = events.find(
    (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
      event.type === "session.opened" && event.sessionId === "child-a",
  );
  assert.equal(openedB?.toolCallId, "call-b");
  assert.equal(openedA?.toolCallId, "call-a");

  // 4. Child turn error settles any running streamed tool call on the child
  bridge.notify("session.stream", {
    sessionId: "child-b",
    frame: {
      type: "chunk",
      attemptId: "att-1",
      index: 0,
      revision: 1,
      time: 1012,
      chunk: {
        type: "tool-call-delta",
        id: "child-tool-1",
        name: "bash",
        argumentsDelta: '{"command":"ls"}',
      },
    },
  });
  bridge.notify("session.event", {
    sessionId: "child-b",
    event: {
      type: "turn/end",
      seq: 2,
      time: 1013,
      data: {
        turn: 0,
        reason: { kind: "error", error: { message: "Stream disconnected" } },
      },
    },
    images: [],
  });

  const childToolItems = events.filter(
    (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
      event.type === "timeline.item" &&
      event.sessionId === "child-b" &&
      event.item.type === "tool_call",
  );
  const lastToolItem = childToolItems.at(-1)?.item;
  assert.equal(lastToolItem?.type, "tool_call");
  if (lastToolItem?.type === "tool_call") {
    assert.equal(lastToolItem.status, "failed");
    assert.equal(lastToolItem.error, "Stream disconnected");
  }

  await connection.close();
});

test("waits for exact parent call identity when an ambiguous child finishes before its launch result", async () => {
  const bridge = new FakeBridge();
  const provider = createDshProvider({
    createBridge: async () => bridge,
    detectDshVersion: noVersionWarning,
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-early-child",
      sessionId: "paseo-root",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    await tick();
    let seq = 0;
    const durable = (sessionId: string, type: string, data: Record<string, unknown>) => {
      bridge.notify("session.event", {
        sessionId,
        event: { type, seq: seq++, time: 1, data },
        images: [],
      });
    };
    for (const callId of ["call-a", "call-b"]) {
      durable("native-new", "tool/call", {
        callId,
        name: "subagent",
        arguments: JSON.stringify({ description: "Same task", prompt: "Inspect" }),
      });
    }
    bridge.notify("session.child", {
      sessionId: "child-b",
      parentSessionId: "native-new",
      cwd: "/repo",
    });
    durable("child-b", "subagent/descriptor", { mode: "continuable", label: "Same task" });
    durable("native-new", "subagent/catalog", {
      childId: "child-b", mode: "continuable", label: "Same task",
    });
    durable("child-b", "turn/start", { turn: 1 });
    durable("child-b", "assistant/message", {
      turn: 1, step: 1,
      message: { id: "early-report", content: [{ type: "text", text: "Finished early" }] },
    });
    durable("child-b", "turn/end", { turn: 1 });
    assert.equal(events.some((event) => event.type === "session.opened" && event.sessionId === "child-b"), false);

    durable("native-new", "tool/result", {
      message: { toolCallId: "call-b", content: [{ type: "text", text: "started subagent child-b" }] },
    });
    const childOpened = events.filter(
      (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
        event.type === "session.opened" && event.sessionId === "child-b",
    );
    assert.equal(childOpened.length, 1);
    assert.equal(childOpened[0]?.toolCallId, "call-b");
    const childEvents = events.filter((event) => "sessionId" in event && event.sessionId === "child-b");
    assert.deepEqual(childEvents.map((event) => event.type), [
      "session.opened", "session.turn", "timeline.item", "session.turn",
    ]);
    assert.deepEqual(childEvents.filter((event) => event.type === "session.turn").map((event) => event.state), ["started", "completed"]);
    assert.equal(events.some((event) => event.type === "timeline.item" && event.item.type === "tool_call" && event.item.callId === "call-a" && event.item.detail.type === "sub_agent" && event.item.detail.childSessionId === "child-b"), false);
  } finally {
    await connection.close();
  }
});

test("opens a buffered parent before its already-finished nested subagent", async () => {
  const bridge = new FakeBridge();
  const provider = createDshProvider({ createBridge: async () => bridge, detectDshVersion: noVersionWarning });
  const connection = await provider.connect({
    versions: [1], capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open", requestId: "open-nested", sessionId: "paseo-root",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, history: "skip",
    });
    await tick();
    await tick();
    let seq = 0;
    const durable = (sessionId: string, type: string, data: Record<string, unknown>) => {
      bridge.notify("session.event", { sessionId, event: { type, seq: seq++, time: 1, data }, images: [] });
    };
    for (const callId of ["call-a", "call-b"]) {
      durable("native-new", "tool/call", {
        callId, name: "subagent", arguments: JSON.stringify({ description: "Same task", prompt: "Inspect" }),
      });
    }
    bridge.notify("session.child", { sessionId: "child-b", parentSessionId: "native-new", cwd: "/repo" });
    durable("child-b", "subagent/descriptor", { mode: "continuable", label: "Same task" });
    durable("native-new", "subagent/catalog", { childId: "child-b", mode: "continuable", label: "Same task" });
    durable("child-b", "turn/start", { turn: 1 });
    durable("child-b", "tool/call", {
      callId: "grand-call", name: "subagent", arguments: JSON.stringify({ description: "Nested task" }),
    });
    bridge.notify("session.child", { sessionId: "grandchild", parentSessionId: "child-b", cwd: "/repo" });
    durable("child-b", "subagent/catalog", { childId: "grandchild", mode: "continuable", label: "Nested task" });
    durable("grandchild", "turn/start", { turn: 1 });
    durable("grandchild", "assistant/message", {
      turn: 1, step: 1, message: { id: "nested-report", content: [{ type: "text", text: "Nested report" }] },
    });
    durable("grandchild", "turn/end", { turn: 1 });
    durable("child-b", "tool/result", {
      message: { toolCallId: "grand-call", content: [{ type: "text", text: "started subagent grandchild" }] },
    });
    durable("child-b", "turn/end", { turn: 1 });
    assert.equal(events.some((event) => "sessionId" in event && ["child-b", "grandchild"].includes(event.sessionId)), false);

    durable("native-new", "tool/result", {
      message: { toolCallId: "call-b", content: [{ type: "text", text: "started subagent child-b" }] },
    });
    const opened = events.filter(
      (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
        event.type === "session.opened" && ["child-b", "grandchild"].includes(event.sessionId),
    );
    assert.deepEqual(opened.map((event) => [event.sessionId, event.parentSessionId, event.toolCallId]), [
      ["child-b", "paseo-root", "call-b"], ["grandchild", "child-b", "grand-call"],
    ]);
    const grandchildEvents = events.filter((event) => "sessionId" in event && event.sessionId === "grandchild");
    assert.deepEqual(grandchildEvents.map((event) => event.type), ["session.opened", "session.turn", "timeline.item", "session.turn"]);
    assert.deepEqual(grandchildEvents.filter((event) => event.type === "session.turn").map((event) => event.state), ["started", "completed"]);
  } finally {
    await connection.close();
  }
});

test("coalesces high-frequency parallel subagent streams and settles exact text and tool args", async () => {
  const clock = createFakeClock(10_000);
  const bridge = new FakeBridge();
  const provider = createDshProvider({
    createBridge: async () => bridge,
    detectDshVersion: noVersionWarning,
    streamCoalesce: { windowMs: 120, timers: clock.timers, now: clock.now },
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  try {
    await connection.send({
      type: "session.open",
      requestId: "open-burst",
      sessionId: "paseo-root",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    await tick();

    const childIds = ["child-1", "child-2", "child-3"];
    for (const [idx, childId] of childIds.entries()) {
      const callId = `call-sub-${idx}`;
      bridge.notify("session.event", {
        sessionId: "native-new",
        event: {
          type: "tool/call",
          seq: idx,
          time: 10,
          data: { callId, name: "subagent", arguments: JSON.stringify({ description: `Worker ${idx}` }) },
        },
        images: [],
      });
      bridge.notify("session.child", { sessionId: childId, parentSessionId: "native-new", cwd: "/repo" });
      bridge.notify("session.event", {
        sessionId: childId,
        event: { type: "subagent/descriptor", seq: 0, time: 11, data: { mode: "continuable", label: `Worker ${idx}` } },
        images: [],
      });
      bridge.notify("session.event", {
        sessionId: childId,
        event: { type: "turn/start", seq: 1, time: 12, data: { turn: 1 } },
        images: [],
      });
      bridge.notify("session.stream", {
        sessionId: childId,
        frame: { type: "start", attemptId: `att-${idx}`, revision: 0, turn: 1, step: 1 },
      });
    }

    const beforeBurstIndex = events.length;
    // Simulate 1 second of 550+ frames/s across 3 parallel subagents (text + reasoning + write tool args).
    const writeChunks = ['{"file_path":"/repo/out.ts","content":"', ...Array.from({ length: 58 }, (_, k) => `line${k};`), '"}'];
    for (let step = 0; step < 180; step++) {
      for (const [idx, childId] of childIds.entries()) {
        if (step < 60) {
          bridge.notify("session.stream", {
            sessionId: childId,
            frame: {
              type: "chunk",
              attemptId: `att-${idx}`,
              revision: 1,
              index: step,
              time: clock.now(),
              chunk: { type: "reasoning-delta", index: 0, text: `r${step}` },
            },
          });
        } else if (step < 120) {
          bridge.notify("session.stream", {
            sessionId: childId,
            frame: {
              type: "chunk",
              attemptId: `att-${idx}`,
              revision: 1,
              index: step,
              time: clock.now(),
              chunk: { type: "text-delta", index: 1, text: `  t${step}` },
            },
          });
        } else {
          const argPart = writeChunks[step - 120] ?? "";
          bridge.notify("session.stream", {
            sessionId: childId,
            frame: {
              type: "chunk",
              attemptId: `att-${idx}`,
              revision: 1,
              index: step,
              time: clock.now(),
              chunk: {
                type: "tool-call-delta",
                index: 2,
                id: `tool-${idx}`,
                name: step === 120 ? "write" : undefined,
                argumentsDelta: argPart,
              },
            },
          });
        }
      }
      clock.advanceBy(6);
    }

    clock.advanceBy(120);
    const burstEvents = events.slice(beforeBurstIndex).filter((e) => e.type === "timeline.item");
    // 540 input frames across 3 parallel subagents over ~1.1s coalesce down to <= 40 emitted frames.
    assert.ok(burstEvents.length <= 45, `expected coalesced burst <= 45 frames, got ${burstEvents.length}`);

    for (const [idx, childId] of childIds.entries()) {
      const childItems = burstEvents.filter(
        (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
          e.type === "timeline.item" && e.sessionId === childId,
      );
      const reasoningText = childItems
        .filter((e) => e.item.type === "reasoning")
        .map((e) => (e.item.type === "reasoning" ? e.item.text : ""))
        .join("");
      const assistantText = childItems
        .filter((e) => e.item.type === "assistant_message")
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""))
        .join("");
      const expectedReasoning = Array.from({ length: 60 }, (_, s) => `r${s}`).join("");
      const expectedAssistant = Array.from({ length: 60 }, (_, s) => `  t${60 + s}`).join("");
      assert.equal(reasoningText, expectedReasoning);
      assert.equal(assistantText, expectedAssistant);
      const lastTool = childItems.filter((e) => e.item.type === "tool_call").at(-1);
      assert.ok(lastTool && lastTool.item.type === "tool_call");
      assert.equal(lastTool.item.detail.type, "write");
      if (lastTool.item.detail.type === "write") {
        assert.equal(lastTool.item.detail.filePath, "/repo/out.ts");
        assert.equal(
          lastTool.item.detail.content,
          Array.from({ length: 58 }, (_, k) => `line${k};`).join(""),
        );
      }

      // Settled assistant/message only emits unstreamed tail after flush.
      bridge.notify("session.event", {
        sessionId: childId,
        event: {
          type: "assistant/message",
          seq: 10,
          time: clock.now(),
          data: {
            turn: 1,
            step: 1,
            message: {
              id: `msg-${idx}`,
              content: [
                { type: "reasoning", text: expectedReasoning },
                { type: "text", text: `${expectedAssistant} [tail]` },
              ],
            },
          },
        },
        images: [],
      });
      const tailEvents = events
        .filter(
          (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
            e.type === "timeline.item" && e.sessionId === childId && e.item.type === "assistant_message",
        )
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""));
      assert.equal(tailEvents.at(-1), " [tail]");
    }
    assert.equal(clock.pendingCount(), 0);
  } finally {
    await connection.close();
    assert.equal(clock.pendingCount(), 0);
  }
});

test("flushes parent subagent call before correlation and enforces ordering and timer cleanup on boundaries", async () => {
  const clock = createFakeClock(10_000);
  const bridge = new FakeBridge();
  const provider = createDshProvider({
    createBridge: async () => bridge,
    detectDshVersion: noVersionWarning,
    streamCoalesce: { windowMs: 120, timers: clock.timers, now: clock.now },
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  try {
    await connection.send({
      type: "session.open",
      requestId: "open-boundaries",
      sessionId: "paseo-root",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    await tick();

    // 1. The first text delta flushes immediately (leading edge); the following
    // tool-call-delta then sits inside the 120 ms window.
    bridge.notify("session.stream", {
      sessionId: "native-new",
      frame: { type: "start", attemptId: "root-a1", revision: 0, turn: 1, step: 1 },
    });
    bridge.notify("session.stream", {
      sessionId: "native-new",
      frame: { type: "chunk", attemptId: "root-a1", revision: 1, index: 0, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "Spawning" } },
    });
    clock.advanceBy(10);
    bridge.notify("session.stream", {
      sessionId: "native-new",
      frame: {
        type: "chunk",
        attemptId: "root-a1",
        revision: 2,
        index: 1,
        time: clock.now(),
        chunk: {
          type: "tool-call-delta",
          index: 1,
          id: "parent-sub-call",
          name: "subagent",
          argumentsDelta: '{"description":"Buffered task","prompt":"Go"}',
        },
      },
    });
    // Still buffered because within 120ms window.
    assert.equal(clock.pendingCount(), 1);

    // Child opens immediately; correlateChildWithParentCall must flush parent first so child gets toolCallId & description.
    bridge.notify("session.child", { sessionId: "child-corr", parentSessionId: "native-new", cwd: "/repo" });
    // The child's turn/start reaches ensureChildOpened -> correlateChildWithParentCall,
    // which flushes the buffered parent tool-call-delta before attaching the child.
    bridge.notify("session.event", {
      sessionId: "child-corr",
      event: { type: "turn/start", seq: 0, time: clock.now(), data: { turn: 1 } },
      images: [],
    });
    const childOpened = events.find(
      (e): e is Extract<ProviderEvent, { type: "session.opened" }> =>
        e.type === "session.opened" && e.sessionId === "child-corr",
    );
    assert.ok(childOpened);
    // After correlation, the parent call must have flushed, so parent pendingCount is 0.
    assert.equal(clock.pendingCount(), 0);
    assert.equal(childOpened.toolCallId, "parent-sub-call");
    assert.equal(childOpened.description, "Buffered task");

    // 2. Child streams a tool-call-delta, then tool/result arrives within window: no late timer flips completed back to running.
    bridge.notify("session.stream", {
      sessionId: "child-corr",
      frame: { type: "start", attemptId: "c-a1", revision: 0, turn: 1, step: 1 },
    });
    bridge.notify("session.stream", {
      sessionId: "child-corr",
      frame: { type: "chunk", attemptId: "c-a1", revision: 1, index: 0, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "Lead" } },
    });
    clock.advanceBy(10);
    bridge.notify("session.stream", {
      sessionId: "child-corr",
      frame: {
        type: "chunk",
        attemptId: "c-a1",
        revision: 2,
        index: 1,
        time: clock.now(),
        chunk: { type: "tool-call-delta", index: 1, id: "child-bash", name: "bash", argumentsDelta: '{"command":"ls"}' },
      },
    });
    bridge.notify("session.event", {
      sessionId: "child-corr",
      event: {
        type: "tool/result",
        seq: 1,
        time: clock.now(),
        data: { message: { toolCallId: "child-bash", content: [{ type: "text", text: "ok" }] } },
      },
      images: [],
    });
    clock.advanceBy(200);
    const bashItems = events.filter(
      (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
        e.type === "timeline.item" && e.sessionId === "child-corr" && e.item.type === "tool_call" && e.item.callId === "child-bash",
    );
    assert.deepEqual(
      bashItems.map((e) => (e.item.type === "tool_call" ? e.item.status : null)),
      ["running", "completed"],
    );

    // 3. Buffered text on child flushes on session.close before session.turn(canceled) and leaves zero timers.
    bridge.notify("session.stream", {
      sessionId: "child-corr",
      frame: { type: "chunk", attemptId: "c-a1", revision: 3, index: 2, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "BeforeClose" } },
    });
    clock.advanceBy(10);
    bridge.notify("session.stream", {
      sessionId: "child-corr",
      frame: { type: "chunk", attemptId: "c-a1", revision: 4, index: 3, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "Closing" } },
    });
    assert.equal(clock.pendingCount(), 1);
    await connection.send({ type: "session.close", requestId: "close-1", sessionId: "paseo-root" });
    await tick();
    await tick();
    assert.equal(clock.pendingCount(), 0);
    const childEventsAfter = events.filter((e) => "sessionId" in e && e.sessionId === "child-corr");
    const lastTextIdx = childEventsAfter.findLastIndex(
      (e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "Closing",
    );
    const canceledIdx = childEventsAfter.findLastIndex(
      (e) => e.type === "session.turn" && e.state === "canceled",
    );
    assert.ok(lastTextIdx >= 0 && canceledIdx > lastTextIdx);

    const countAtClose = events.length;
    clock.advanceBy(500);
    assert.equal(events.length, countAtClose);
  } finally {
    await connection.close();
    assert.equal(clock.pendingCount(), 0);
  }
});

test("keeps buffered ambiguous child events gated until opened and discards unopened buffers on failure", async () => {
  const clock = createFakeClock(10_000);
  const bridge = new FakeBridge();
  const provider = createDshProvider({
    createBridge: async () => bridge,
    detectDshVersion: noVersionWarning,
    streamCoalesce: { windowMs: 120, timers: clock.timers, now: clock.now },
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  try {
    await connection.send({
      type: "session.open",
      requestId: "open-ambig",
      sessionId: "paseo-root",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    await tick();

    for (const callId of ["ambig-1", "ambig-2"]) {
      bridge.notify("session.event", {
        sessionId: "native-new",
        event: {
          type: "tool/call",
          seq: 1,
          time: clock.now(),
          data: { callId, name: "subagent", arguments: JSON.stringify({ description: "Same task" }) },
        },
        images: [],
      });
    }
    bridge.notify("session.child", { sessionId: "child-unopened", parentSessionId: "native-new", cwd: "/repo" });
    bridge.notify("session.event", {
      sessionId: "child-unopened",
      event: { type: "subagent/descriptor", seq: 0, time: clock.now(), data: { mode: "continuable", label: "Same task" } },
      images: [],
    });
    bridge.notify("session.stream", {
      sessionId: "child-unopened",
      frame: { type: "chunk", attemptId: "u-a1", revision: 0, index: 0, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "First" } },
    });
    clock.advanceBy(10);
    bridge.notify("session.stream", {
      sessionId: "child-unopened",
      frame: { type: "chunk", attemptId: "u-a1", revision: 1, index: 1, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "Second" } },
    });
    // Even after the coalescer window elapses, ambiguous child must not leak events before session.opened.
    clock.advanceBy(120);
    assert.equal(events.some((e) => "sessionId" in e && e.sessionId === "child-unopened"), false);

    // Bridge crash drops unopened child buffers and clears timers without emitting ghost child events.
    bridge.fail(new Error("bridge died"));
    assert.equal(clock.pendingCount(), 0);
    assert.equal(events.some((e) => "sessionId" in e && e.sessionId === "child-unopened"), false);
  } finally {
    await connection.close();
    assert.equal(clock.pendingCount(), 0);
  }
});

test("flushes coalesced stream before todo/write and does not seed lastTodos on history skip", async () => {
  const clock = createFakeClock(20_000);
  const bridge = new FakeBridge();
  bridge.openedEvents = [
    {
      type: "todo/write",
      seq: 1,
      time: clock.now(),
      data: {
        todos: [
          { content: "Step 1", status: "completed" },
          { content: "Step 2", status: "pending" },
        ],
      },
    },
  ];
  const provider = createDshProvider({
    createBridge: async () => bridge,
    detectDshVersion: noVersionWarning,
    streamCoalesce: { windowMs: 120, timers: clock.timers, now: clock.now },
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  try {
    await connection.send({
      type: "session.open",
      requestId: "open-skip",
      sessionId: "paseo-skip",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await tick();
    await tick();
    assert.equal(
      events.some((e) => e.type === "timeline.item" && e.sessionId === "paseo-skip" && e.item.type === "todo"),
      false,
    );

    // Buffered text inside the 120ms coalescer window must flush before todo/write emits.
    bridge.notify("session.stream", {
      sessionId: "native-new",
      frame: { type: "start", attemptId: "a1", revision: 0, turn: 1, step: 1 },
    });
    bridge.notify("session.stream", {
      sessionId: "native-new",
      frame: { type: "chunk", attemptId: "a1", revision: 1, index: 0, time: clock.now(), chunk: { type: "text-delta", index: 0, text: "Working" } },
    });
    clock.advanceBy(10);
    bridge.notify("session.stream", {
      sessionId: "native-new",
      frame: { type: "chunk", attemptId: "a1", revision: 2, index: 1, time: clock.now(), chunk: { type: "text-delta", index: 0, text: " now" } },
    });
    assert.equal(clock.pendingCount(), 1);
    // Identical to the unshown history in openedEvents: must still emit because seed() does not seed lastTodos.
    bridge.notify("session.event", {
      sessionId: "native-new",
      event: {
        type: "todo/write",
        seq: 2,
        time: clock.now(),
        data: {
          todos: [
            { content: "Step 1", status: "completed" },
            { content: "Step 2", status: "pending" },
          ],
        },
      },
      images: [],
    });
    assert.equal(clock.pendingCount(), 0);
    const rootTimeline = events.filter(
      (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
        e.type === "timeline.item" && e.sessionId === "paseo-skip",
    );
    const textIdx = rootTimeline.findIndex((e) => e.item.type === "assistant_message" && e.item.text === " now");
    const todoIdx = rootTimeline.findIndex((e) => e.item.type === "todo");
    assert.ok(textIdx >= 0 && todoIdx > textIdx);
  } finally {
    await connection.close();
    assert.equal(clock.pendingCount(), 0);
  }
});

test("replays historical todo/write snapshots without emitting todo_write tool cards", async () => {
  const replayBridge = new FakeBridge();
  replayBridge.openedEvents = [
    {
      type: "tool/call",
      seq: 1,
      time: 1_000,
      data: { callId: "r-call", name: "todo_write", arguments: '{"todos":[{"content":"A","status":"pending"}]}' },
    },
    {
      type: "todo/write",
      seq: 2,
      time: 1_001,
      data: { todos: [{ content: "A", status: "pending" }] },
    },
    {
      type: "tool/result",
      seq: 3,
      time: 1_002,
      data: { message: { toolCallId: "r-call", content: [{ type: "text", text: "Updated" }] } },
    },
    {
      type: "todo/write",
      seq: 4,
      time: 1_003,
      data: { todos: [{ content: "A", status: "completed" }] },
    },
  ];
  const provider = createDshProvider({
    createBridge: async () => replayBridge,
    detectDshVersion: noVersionWarning,
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  try {
    await connection.send({
      type: "session.open",
      requestId: "open-replay",
      sessionId: "paseo-replay",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      persistence: { version: 1, data: { dshSessionId: "native-replay" } },
      history: "replay",
    });
    await tick();
    await tick();
    assert.equal(events.some((e) => e.type === "request.failed"), false);
    assert.equal(events.some((e) => e.type === "session.ready"), true);
    const replayedTimeline = events.filter(
      (e): e is Extract<ProviderEvent, { type: "timeline.item" }> =>
        e.type === "timeline.item" && e.sessionId === "paseo-replay",
    );
    assert.equal(replayedTimeline.some((e) => e.item.type === "tool_call"), false);
    const replayedTodos = replayedTimeline.filter((e) => e.item.type === "todo");
    assert.deepEqual(
      replayedTodos.map((e) => (e.item.type === "todo" ? e.item.items[0]?.status : undefined)),
      ["pending", "completed"],
    );
  } finally {
    await connection.close();
  }
});

test("isolates subagent and subagent_fork todo/write events and suppresses them without session.subsession", async () => {
  for (const subsessionsEnabled of [true, false]) {
    const bridge = new FakeBridge();
    const provider = createDshProvider({
      createBridge: async () => bridge,
      detectDshVersion: noVersionWarning,
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: subsessionsEnabled
        ? ["prompt.message", "session.persistence", "session.subsession"]
        : ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({
        type: "session.open",
        requestId: "open-root",
        sessionId: "paseo-root",
        config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await tick();
      await tick();

      // Standard subagent child whose first visible event is todo/write.
      bridge.notify("session.child", {
        sessionId: "child-todo",
        parentSessionId: "native-new",
        cwd: "/repo",
        agentPreset: "standard",
        label: "Researcher",
      });
      bridge.notify("session.event", {
        sessionId: "child-todo",
        event: {
          type: "tool/call",
          seq: 1,
          time: 1_000,
          data: { callId: "child-todo-call", name: "todo_write", arguments: '{"todos":[{"content":"Inspect","status":"in_progress"}]}' },
        },
        images: [],
      });
      assert.equal(events.some((e) => e.type === "session.opened" && e.sessionId === "child-todo"), false);

      bridge.notify("session.event", {
        sessionId: "child-todo",
        event: {
          type: "todo/write",
          seq: 2,
          time: 1_001,
          data: { todos: [{ content: "Inspect", status: "in_progress" }] },
        },
        images: [],
      });

      // Forked subagent child (`subagent_fork`, provider: "fork") writing its own todo snapshot.
      bridge.notify("session.child", {
        sessionId: "child-fork",
        parentSessionId: "native-new",
        cwd: "/repo",
        provider: "fork",
        label: "Verifier",
      });
      bridge.notify("session.event", {
        sessionId: "child-fork",
        event: {
          type: "todo/write",
          seq: 5,
          time: 1_002,
          data: { todos: [{ content: "Verify fork", status: "pending" }] },
        },
        images: [],
      });

      // Root never receives child todos regardless of host subsession support.
      assert.equal(
        events.some((e) => e.type === "timeline.item" && e.sessionId === "paseo-root" && e.item.type === "todo"),
        false,
      );

      for (const childId of ["child-todo", "child-fork"]) {
        const openedIdx = events.findIndex((e) => e.type === "session.opened" && e.sessionId === childId);
        const todoIdx = events.findIndex(
          (e) => e.type === "timeline.item" && e.sessionId === childId && e.item.type === "todo",
        );
        if (subsessionsEnabled) {
          assert.ok(openedIdx >= 0 && todoIdx > openedIdx);
        } else {
          assert.equal(openedIdx, -1);
          assert.equal(todoIdx, -1);
        }
      }
    } finally {
      await connection.close();
    }
  }
});
