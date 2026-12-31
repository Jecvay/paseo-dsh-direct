import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { BridgeInitializeResult } from "../shared/bridge-protocol.js";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import { MAX_STARTUP_TIMEOUT_SECONDS } from "../shared/startup-timeout.js";
import { resolveDshHome } from "./dsh-home.js";
import {
  assertBridgeHandshake,
  assertSurfaceRowsPresent,
  BridgeRequestTimeoutError,
  bridgeEnv,
  createBridgePatch,
  DISABLED_SURFACE_ROWS,
  dumpedRowIds,
  ensureDshProfile,
  launchDshBridge,
  missingSurfaceRows,
  describeIgnoredFrame,
  describeNullIdResponse,
  parseBridgeLine,
  resolveDshExecutable,
  resolveDshLaunch,
  startupTimeoutError,
} from "./bridge-client.js";

describe("bridgeEnv", () => {
  it("keeps plugin-owned variables and DSH home out of session overrides", () => {
    assert.deepEqual(
      bridgeEnv({
        providerLaunch: {
          command: "dsh",
          args: [],
          env: {
            DSH_HOME: "/daemon",
            PASEO_DSH_DIRECT_PROFILE: "daemon-direct",
            PASEO_DSH_PROFILE: "daemon-legacy",
            PASEO_DSH_EXECUTABLE: "/daemon/dsh",
            FOO: "a",
          },
        },
        env: {
          DSH_HOME: "/session",
          PASEO_DSH_DIRECT_PROFILE: "session-direct",
          PASEO_DSH_PROFILE: "session-legacy",
          PASEO_DSH_EXECUTABLE: "/session/dsh",
          BAR: "b",
        },
      }),
      {
        DSH_HOME: "/daemon",
        PASEO_DSH_DIRECT_PROFILE: "daemon-direct",
        PASEO_DSH_PROFILE: "daemon-legacy",
        PASEO_DSH_EXECUTABLE: "/daemon/dsh",
        FOO: "a",
        BAR: "b",
      },
    );
  });
});

describe("resolveDshHome", () => {
  it("follows DSH_HOME, ignores a blank value, and expands a tilde", () => {
    assert.equal(resolveDshHome({}), path.join(homedir(), ".dsh"));
    assert.equal(resolveDshHome({ DSH_HOME: "   " }), path.join(homedir(), ".dsh"));
    assert.equal(resolveDshHome({ DSH_HOME: "/srv/dsh/" }), "/srv/dsh");
    assert.equal(resolveDshHome({ DSH_HOME: "~/alt" }), path.join(homedir(), "alt"));
  });
});

describe("createBridgePatch", () => {
  it("disables the web surface rows before inserting the bridge", () => {
    const patch = createBridgePatch({ profile: "paseo", bridgePath: "/tmp/b/dsh-bridge.mjs" });
    assert.deepEqual(
      patch.slice(0, DISABLED_SURFACE_ROWS.length),
      DISABLED_SURFACE_ROWS.map((id) => ({ id, disabled: true })),
    );
    assert.ok(DISABLED_SURFACE_ROWS.includes("web-startup"));
    // Otherwise the browser forwarder takes approvals and questions first and never answers.
    assert.ok(DISABLED_SURFACE_ROWS.includes("api-remotes"));
    assert.deepEqual(patch.at(-1), {
      insert: [{ id: "paseo-dsh-bridge", name: "/tmp/b/dsh-bridge.mjs", config: { profile: "paseo" } }],
    });
    assert.ok(!JSON.stringify(patch).includes("preset-"));
  });

  it("adds ephemeral storage and MCP servers", () => {
    const patch = createBridgePatch({
      profile: "paseo",
      bridgePath: "/b.mjs",
      sessionsRoot: "/tmp/s",
      mcpServers: [{ serverName: "x", transport: "streamable-http", url: "http://127.0.0.1:1/mcp" }],
    });
    assert.deepEqual(patch[DISABLED_SURFACE_ROWS.length], {
      id: "session-persistence-jsonl",
      config: { root: "/tmp/s" },
    });
    assert.deepEqual(patch.at(-1), { insert: [{ id: "paseo-dsh-bridge", name: "/b.mjs", config: {
      profile: "paseo", mcpServers: [{ serverName: "x", transport: "streamable-http", url: "http://127.0.0.1:1/mcp" }],
    } }] });
  });

  it("marks a lightweight bridge for settings-only operations", () => {
    const patch = createBridgePatch({ profile: "paseo", bridgePath: "/b.mjs", lightweight: true });
    assert.deepEqual(patch.at(-1), { insert: [{ id: "paseo-dsh-bridge", name: "/b.mjs", config: {
      profile: "paseo", lightweight: true,
    } }] });
  });
});

describe("ensureDshProfile", () => {
  async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-dsh-profile-test-"));
    const home = path.join(root, "home");
    const log = path.join(root, "calls.log");
    const executable = path.join(root, "fake-dsh");
    // Records its arguments and creates the profile like `dsh --from-default-profile`.
    await writeFile(
      executable,
      `#!/bin/sh\necho "$@" >> "${log}"\nmkdir -p "$DSH_HOME/profiles/$2"\nprintf '{}' > "$DSH_HOME/profiles/$2/package.json"\necho tree\n`,
    );
    await chmod(executable, 0o755);
    return { root, home, log, executable, env: { ...process.env, DSH_HOME: home } };
  }

  it("aborts profile creation and waits until its child has exited", async () => {
    const f = await fixture();
    const record = path.join(f.root, "profile-child.json");
    await writeFile(f.executable, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(record)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
    const controller = new AbortController();
    try {
      const creating = ensureDshProfile({ executable: f.executable, profile: DEFAULT_PROFILE, env: f.env, createIfMissing: true, signal: controller.signal });
      while (true) {
        try { await stat(record); break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      controller.abort();
      await assert.rejects(creating, { name: "AbortError" });
      const pid = Number((await readFile(record, "utf8")).trim());
      assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH");
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("creates the default profile once from the web template", async () => {
    const f = await fixture();
    try {
      await ensureDshProfile({ executable: f.executable, profile: DEFAULT_PROFILE, env: f.env, createIfMissing: true });
      await ensureDshProfile({ executable: f.executable, profile: DEFAULT_PROFILE, env: f.env, createIfMissing: true });
      assert.ok((await stat(path.join(f.home, "profiles", DEFAULT_PROFILE))).isDirectory());
      assert.equal(
        await readFile(f.log, "utf8"),
        `--profile ${DEFAULT_PROFILE} --from-default-profile web --dump-config\n`,
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("reports a missing explicit profile instead of creating it", async () => {
    const f = await fixture();
    try {
      await assert.rejects(
        ensureDshProfile({ executable: f.executable, profile: "custom", env: f.env, createIfMissing: false }),
        /DSH profile "custom" is not usable.*--from-default-profile web/,
      );
      await assert.rejects(stat(f.log));
      await mkdir(path.join(f.home, "profiles", "custom"), { recursive: true });
      await writeFile(path.join(f.home, "profiles", "custom", "package.json"), "{}");
      await ensureDshProfile({ executable: f.executable, profile: "custom", env: f.env, createIfMissing: false });
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("does not treat a directory without a manifest as an existing profile", async () => {
    const f = await fixture();
    try {
      await mkdir(path.join(f.home, "profiles", DEFAULT_PROFILE), { recursive: true });
      await ensureDshProfile({ executable: f.executable, profile: DEFAULT_PROFILE, env: f.env, createIfMissing: true });
      assert.equal(
        await readFile(f.log, "utf8"),
        `--profile ${DEFAULT_PROFILE} --from-default-profile web --dump-config\n`,
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("reports a non-empty directory without a manifest instead of replacing it", async () => {
    const f = await fixture();
    try {
      const directory = path.join(f.home, "profiles", DEFAULT_PROFILE);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "user-note.txt"), "keep");
      await assert.rejects(
        ensureDshProfile({ executable: f.executable, profile: DEFAULT_PROFILE, env: f.env, createIfMissing: true }),
        /not usable.*not an empty directory/,
      );
      assert.equal(await readFile(path.join(directory, "user-note.txt"), "utf8"), "keep");
      await assert.rejects(stat(f.log));
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("does not replace a file at the default profile path", async () => {
    const f = await fixture();
    try {
      const target = path.join(f.home, "profiles", DEFAULT_PROFILE);
      await mkdir(path.join(f.home, "profiles"), { recursive: true });
      await writeFile(target, "keep");
      await assert.rejects(
        ensureDshProfile({ executable: f.executable, profile: DEFAULT_PROFILE, env: f.env, createIfMissing: true }),
        /not usable.*not an empty directory/,
      );
      assert.equal(await readFile(target, "utf8"), "keep");
      await assert.rejects(stat(f.log));
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe("resolveDshLaunch", () => {
  const launch = { command: "/opt/bin/dsh", args: ["run", "dsh"] };

  it("prefers PASEO_DSH_EXECUTABLE, then Paseo's launch, then dsh from PATH", () => {
    assert.deepEqual(resolveDshLaunch(" /custom/dsh ", launch), { command: "/custom/dsh", args: [] });
    assert.deepEqual(resolveDshLaunch(undefined, launch), launch);
    assert.deepEqual(resolveDshLaunch("   ", launch), launch);
    assert.deepEqual(resolveDshLaunch(undefined), { command: "dsh", args: [] });
    assert.equal(resolveDshExecutable("", launch), "/opt/bin/dsh");
    assert.equal(resolveDshExecutable(undefined), "dsh");
  });
});

describe("profile row guard", () => {
  const yaml = DISABLED_SURFACE_ROWS.map((id) => `- id: ${id}\n  name: x`).join("\n");

  it("finds row ids in YAML and JSON dumps", () => {
    assert.deepEqual([...dumpedRowIds(yaml)].sort(), [...DISABLED_SURFACE_ROWS].sort());
    const json = JSON.stringify(DISABLED_SURFACE_ROWS.map((id) => ({ id })));
    assert.deepEqual(missingSurfaceRows(json), []);
    assert.deepEqual(missingSurfaceRows(yaml.replace("id: webserver", "id: http-server")), ["webserver"]);
  });

  const launch = { command: "dsh", args: [] };
  const run = (dump: string | Error) =>
    assertSurfaceRowsPresent({
      launch,
      profile: "paseo",
      env: {},
      dshVersionOf: async () => "0.2.7",
      dump: async () => {
        if (dump instanceof Error) throw dump;
        return dump;
      },
    });

  it("passes when every disabled row exists", async () => {
    await run(yaml);
  });

  it("names the missing row, the dsh version and the web-template requirement", async () => {
    await assert.rejects(run(yaml.replace("id: api-remotes", "id: remotes")), (error: Error) => {
      assert.match(error.message, /DSH 0\.2\.7.*"api-remotes"/);
      assert.match(error.message, /web-template profile/);
      assert.match(error.message, /merge those entries into the web-template profile's cordis\.patch\.yml/);
      assert.match(error.message, /PASEO_DSH_DIRECT_PROFILE/);
      return true;
    });
  });

  it("has no evidence to act on when the dump fails or is empty", async () => {
    await run(new Error("exit 1"));
    await run("  \n");
  });

  it("does not swallow cancellation when the profile dump fails", async () => {
    const controller = new AbortController();
    await assert.rejects(assertSurfaceRowsPresent({
      launch,
      profile: "paseo",
      env: {},
      signal: controller.signal,
      dshVersionOf: async () => "",
      dump: async () => {
        controller.abort();
        throw new Error("terminated");
      },
    }), { name: "AbortError" });
  });
});

describe("parseBridgeLine", () => {
  it("returns protocol messages", () => {
    const ready = { jsonrpc: "2.0", method: "bridge.ready", params: { protocolVersion: 1 } };
    const response = { jsonrpc: "2.0", id: 1, result: {} };
    assert.deepEqual(parseBridgeLine(JSON.stringify(ready)), ready);
    assert.deepEqual(parseBridgeLine(JSON.stringify(response)), response);
  });

  it("skips dsh's own stdout log lines", () => {
    // The deepseek-account model catalog logs to stdout in dsh 0.2.1; the
    // bridge must not treat that line as a protocol failure.
    assert.equal(
      parseBridgeLine(
        "[llm-deepseek-account] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)",
      ),
      undefined,
    );
    assert.equal(parseBridgeLine('{"truncated":'), undefined);
  });

  it("describes an ignored frame without copying its content", () => {
    const secret = "PASEO_TEST_SECRET sk-1234567890 history text";
    const described = describeIgnoredFrame(secret);
    assert.equal(described.includes("PASEO_TEST_SECRET"), false);
    assert.equal(described.includes("sk-1234567890"), false);
    assert.match(described, new RegExp(`${secret.length} chars sha256:[0-9a-f]{12}$`));
    // Same size, different content: the digest still separates the two lines.
    assert.notEqual(describeIgnoredFrame("x".repeat(secret.length)), described);
  });

  it("describes a null-id bridge error by code without copying error.message", () => {
    const response = parseBridgeLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: 'Unexpected token x in JSON: "PASEO_TEST_SECRET"' },
      }),
    ) as Record<string, unknown>;
    assert.equal(
      describeNullIdResponse(response),
      "[paseo-dsh-direct] bridge rejected a request (code -32600)",
    );
    assert.equal(describeNullIdResponse({ id: null, error: { code: "PASEO_TEST_SECRET" } }), undefined);
    assert.equal(describeNullIdResponse({ id: null }), undefined);
  });

  it("skips JSON that is not a protocol object", () => {
    for (const line of ["null", "42", '"log"', "[]", "true"]) assert.equal(parseBridgeLine(line), undefined);
  });
});

describe("bridge frame decoding", () => {
  it("round-trips U+2028 and U+2029 through the real child pipe in both directions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-unicode-frames-"));
    const home = path.join(root, "home");
    await mkdir(path.join(home, "profiles", "fixture"), { recursive: true });
    await writeFile(path.join(home, "profiles", "fixture", "package.json"), "{}");
    const text = "before\u2028middle\u2029after";
    const script = `
      const args = process.argv.slice(1);
      if (args.includes('--dump-config')) {
        console.log(${JSON.stringify(DISABLED_SURFACE_ROWS.map(id => `- id: ${id}`).join("\n"))});
        process.exit(0);
      }
      const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
      send({ jsonrpc: '2.0', method: 'bridge.ready', params: { protocolVersion: 1 } });
      let buffer = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          const request = JSON.parse(line);
          if (request.method === 'bridge.initialize') {
            send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, catalog: { models: [], presets: [], note: ${JSON.stringify(text)} }, capabilities: {} } });
          } else if (request.method === 'session.prompt') {
            send({ jsonrpc: '2.0', id: request.id, result: { received: request.params.content[0].text } });
          } else if (request.method === 'bridge.shutdown') {
            process.exit(0);
          }
        }
      });
    `;
    let bridge: Awaited<ReturnType<typeof launchDshBridge>> | undefined;
    try {
      bridge = await launchDshBridge({
        bridgeSource: "",
        profile: "fixture",
        providerLaunch: {
          command: process.execPath,
          args: ["-e", script, "--"],
          env: { ...process.env, DSH_HOME: home } as Record<string, string>,
        },
      });
      assert.equal((bridge.initialized.catalog as { note?: string }).note, text);
      const echoed = await bridge.request("session.prompt", { sessionId: "s", content: [{ type: "text", text }] });
      assert.equal((echoed as { received?: string }).received, text);
    } finally {
      await bridge?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("request deadline", () => {
  it("rejects timed out requests with BridgeRequestTimeoutError and keeps the bridge usable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-request-timeout-"));
    const home = path.join(root, "home");
    await mkdir(path.join(home, "profiles", "fixture"), { recursive: true });
    await writeFile(path.join(home, "profiles", "fixture", "package.json"), "{}");
    const script = `
      const args = process.argv.slice(1);
      if (args.includes('--dump-config')) {
        console.log(${JSON.stringify(DISABLED_SURFACE_ROWS.map(id => `- id: ${id}`).join("\n"))});
        process.exit(0);
      }
      const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
      send({ jsonrpc: '2.0', method: 'bridge.ready', params: { protocolVersion: 1 } });
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        if (request.method === 'bridge.initialize') {
          send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, catalog: { models: [], presets: [] }, capabilities: {} } });
        } else if (request.method === 'session.prompt') {
          send({ jsonrpc: '2.0', id: request.id, result: { received: request.params.content[0].text } });
        } else if (request.method === 'bridge.shutdown') {
          process.exit(0);
        }
      });
    `;
    let bridge: Awaited<ReturnType<typeof launchDshBridge>> | undefined;
    try {
      bridge = await launchDshBridge({
        bridgeSource: "",
        profile: "fixture",
        providerLaunch: {
          command: process.execPath,
          args: ["-e", script, "--"],
          env: { ...process.env, DSH_HOME: home } as Record<string, string>,
        },
      });
      await assert.rejects(
        bridge.request("session.list", {}, 25),
        (error: unknown) => {
          assert.ok(error instanceof BridgeRequestTimeoutError);
          assert.equal(error.name, "BridgeRequestTimeoutError");
          assert.equal(error.message, "DSH bridge request timed out: session.list");
          assert.equal(error.method, "session.list");
          return true;
        },
      );
      const echoed = await bridge.request("session.prompt", {
        sessionId: "s",
        content: [{ type: "text", text: "still alive" }],
      });
      assert.equal((echoed as { received?: string }).received, "still alive");
    } finally {
      await bridge?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("startupTimeoutError", () => {
  it("points to the setting and its range below the maximum", () => {
    assert.equal(
      startupTimeoutError(15_000).message,
      `DSH bridge did not become ready within 15000ms. If dsh is slow to start, adjust Startup timeout in the DeepSeek Harness plugin's Connection settings (1-${MAX_STARTUP_TIMEOUT_SECONDS}s) and retry.`,
    );
  });

  it("names the maximum and a different cause at the policy limit", () => {
    assert.equal(
      startupTimeoutError(MAX_STARTUP_TIMEOUT_SECONDS * 1000).message,
      `DSH bridge did not become ready within ${MAX_STARTUP_TIMEOUT_SECONDS * 1000}ms. Startup timeout is already at its ${MAX_STARTUP_TIMEOUT_SECONDS}s maximum; the bridge may be failing for another reason.`,
    );
  });
});

describe("bridge ready deadline", () => {
  async function fixture(mode: "delayed" | "never" | "exit") {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-ready-test-"));
    const home = path.join(root, "home");
    const record = path.join(root, "child.json");
    await mkdir(path.join(home, "profiles", "fixture"), { recursive: true });
    await writeFile(path.join(home, "profiles", "fixture", "package.json"), "{}");
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const args = process.argv.slice(1);
      if (args.includes('--dump-config')) {
        console.log(${JSON.stringify(DISABLED_SURFACE_ROWS.map(id => `- id: ${id}`).join("\n"))});
        process.exit(0);
      }
      const patch = args[args.indexOf('--patch') + 1];
      fs.writeFileSync(process.env.FIXTURE_RECORD, JSON.stringify({ pid: process.pid, directory: path.dirname(patch) }));
      if (process.env.FIXTURE_MODE === 'exit') process.exit(7);
      const send = value => console.log(JSON.stringify(value));
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        if (request.method === 'bridge.initialize') {
          // Initialization may take longer than the already completed ready wait.
          setTimeout(() => send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, catalog: { models: [], presets: [] }, capabilities: {} } }), 1_700);
        } else if (request.method === 'bridge.shutdown') {
          process.exit(0);
        }
      });
      if (process.env.FIXTURE_MODE !== 'never') setTimeout(() => send({ jsonrpc: '2.0', method: 'bridge.ready', params: {} }), 400);
    `;
    const bridges: Awaited<ReturnType<typeof launchDshBridge>>[] = [];
    const open = async (startupTimeoutMs: number) => {
      const bridge = await launchDshBridge({
        bridgeSource: "",
        profile: "fixture",
        startupTimeoutMs,
        providerLaunch: {
          command: process.execPath,
          args: ["-e", script, "--"],
          env: { ...process.env, DSH_HOME: home, FIXTURE_RECORD: record, FIXTURE_MODE: mode } as Record<string, string>,
        },
      });
      bridges.push(bridge);
      return bridge;
    };
    const dispose = async () => Promise.allSettled(bridges.map((bridge) => bridge.close()));
    const assertCleaned = async () => {
      const child = JSON.parse(await readFile(record, "utf8")) as { pid: number; directory: string };
      assert.throws(() => process.kill(child.pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH");
      await assert.rejects(stat(child.directory), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    };
    return { root, open, bridges, dispose, assertCleaned };
  }

  it("allows delayed ready with a wider deadline and keeps initialization independent", async () => {
    const f = await fixture("delayed");
    try {
      await assert.rejects(f.open(200), (error: Error) => {
        assert.match(error.message, /did not become ready within 200ms/);
        assert.match(
          error.message,
          new RegExp(
            `adjust Startup timeout in the DeepSeek Harness plugin's Connection settings \\(1-${MAX_STARTUP_TIMEOUT_SECONDS}s\\) and retry`,
          ),
        );
        return true;
      });
      await f.assertCleaned();
      const bridge = await f.open(2_000);
      try { assert.equal(bridge.initialized.protocolVersion, 1); }
      finally { await bridge.close(); }
      await f.assertCleaned();
    } finally { await f.dispose(); await rm(f.root, { recursive: true, force: true }); }
  });

  it("aborts a long never-ready startup and removes its child and temporary directory", async () => {
    const f = await fixture("never");
    const controller = new AbortController();
    try {
      const opening = launchDshBridge({
        bridgeSource: "",
        profile: "fixture",
        startupTimeoutMs: 600_000,
        signal: controller.signal,
        providerLaunch: {
          command: process.execPath,
          args: ["-e", `const fs=require('node:fs');const path=require('node:path');const p=process.argv.slice(1);if(p.includes('--dump-config')){console.log(${JSON.stringify(DISABLED_SURFACE_ROWS.map(id => `- id: ${id}`).join("\\n"))});process.exit(0)}const patch=p[p.indexOf('--patch')+1];fs.writeFileSync(process.env.FIXTURE_RECORD,JSON.stringify({pid:process.pid,directory:path.dirname(patch)}));setInterval(()=>{},1000);`, "--"],
          env: { ...process.env, DSH_HOME: path.join(f.root, "home"), FIXTURE_RECORD: path.join(f.root, "child.json") } as Record<string, string>,
        },
      });
      while (true) {
        try { await stat(path.join(f.root, "child.json")); break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      const child = JSON.parse(await readFile(path.join(f.root, "child.json"), "utf8")) as { pid: number; directory: string };
      const abortedAt = Date.now();
      controller.abort();
      await assert.rejects(opening, { name: "AbortError" });
      assert.ok(Date.now() - abortedAt < 1_000, "abort should not wait for the startup deadline");
      assert.throws(() => process.kill(child.pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH");
      await assert.rejects(stat(child.directory), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    } finally { await f.dispose(); await rm(f.root, { recursive: true, force: true }); }
  });

  it("reports an early exit instead of waiting for the ready deadline", async () => {
    const f = await fixture("exit");
    try {
      await assert.rejects(f.open(5_000), /exited with code 7/);
      await f.assertCleaned();
    } finally { await f.dispose(); await rm(f.root, { recursive: true, force: true }); }
  });
});

describe("assertBridgeHandshake", () => {
  const base: BridgeInitializeResult = {
    protocolVersion: 1,
    profile: "paseo",
    capabilities: { stream: true, approvals: true, questions: true, history: true, cancel: true },
    catalog: { models: [], presets: [] },
  };

  it("accepts a handshake with nothing missing", () => {
    assertBridgeHandshake(base, "0.2.7");
    assertBridgeHandshake({ ...base, missing: [] }, "0.2.7");
  });

  it("lists what is missing with the dsh version", () => {
    assert.throws(
      () => assertBridgeHandshake({ ...base, missing: ["agents.resume", "llm"] }, "0.4.0"),
      /DSH 0\.4\.0.*agents\.resume, llm/,
    );
  });
});

describe("launchDshBridge profile choice", () => {
  async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-dsh-launch-profile-"));
    const home = path.join(root, "home");
    const log = path.join(root, "calls.log");
    const executable = path.join(root, "fake-dsh");
    const rows = DISABLED_SURFACE_ROWS.map((id) => `- id: ${id}`).join("\n");
    await writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
const profile = args[args.indexOf('--profile') + 1];
if (args.includes('--from-default-profile')) {
  const dir = path.join(process.env.DSH_HOME, 'profiles', profile);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  process.exit(0);
}
if (args.includes('--dump-config')) {
  console.log(${JSON.stringify(rows)});
  process.exit(0);
}
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
send({ jsonrpc: '2.0', method: 'bridge.ready', params: {} });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'bridge.initialize') send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 1, catalog: { models: [], presets: [] }, capabilities: {} } });
  else if (request.method === 'bridge.shutdown') process.exit(0);
});
`, { mode: 0o755 });
    return { root, home, log, executable, env: { ...process.env, DSH_HOME: home } as Record<string, string> };
  }

  it("creates the plugin default from the web template when no profile is named", async () => {
    const f = await fixture();
    try {
      const bridge = await launchDshBridge({
        bridgeSource: "",
        executable: f.executable,
        providerLaunch: { command: f.executable, args: [], env: f.env },
      });
      await bridge.close();
      const calls = (await readFile(f.log, "utf8")).trim().split("\n");
      assert.equal(calls[0], `--profile ${DEFAULT_PROFILE} --from-default-profile web --dump-config`);
      assert.ok(calls.includes(`--profile ${DEFAULT_PROFILE} --dump-config`));
      assert.ok(calls.some((line) => line.startsWith(`--profile ${DEFAULT_PROFILE} --patch `)));
      assert.ok((await stat(path.join(f.home, "profiles", DEFAULT_PROFILE, "package.json"))).isFile());
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("launches an existing web-template paseo profile without creating or changing it", async () => {
    const f = await fixture();
    try {
      const legacy = path.join(f.home, "profiles", "paseo");
      await mkdir(legacy, { recursive: true });
      await writeFile(path.join(legacy, "package.json"), JSON.stringify({
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
      }));
      const patch = path.join(legacy, "cordis.patch.yml");
      await writeFile(patch, "custom: true\n");
      const bridge = await launchDshBridge({
        bridgeSource: "",
        executable: f.executable,
        providerLaunch: { command: f.executable, args: [], env: f.env },
      });
      await bridge.close();
      const calls = (await readFile(f.log, "utf8")).trim().split("\n");
      assert.ok(calls.every((line) => !line.includes("--from-default-profile")));
      assert.ok(calls.some((line) => line.startsWith("--profile paseo --patch ")));
      assert.equal(await readFile(patch, "utf8"), "custom: true\n");
      await assert.rejects(stat(path.join(f.home, "profiles", DEFAULT_PROFILE)));
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects a missing explicit profile before spawning dsh", async () => {
    const f = await fixture();
    try {
      await assert.rejects(
        launchDshBridge({
          bridgeSource: "",
          profile: "missing",
          executable: f.executable,
          providerLaunch: { command: f.executable, args: [], env: f.env },
        }),
        /not usable.*--from-default-profile web/,
      );
      await assert.rejects(stat(f.log));
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("rejects the reserved desktop profile before touching its directory or spawning dsh", async () => {
    const f = await fixture();
    try {
      const check = async (profile: string, target: string) => {
        await assert.rejects(
          launchDshBridge({
            bridgeSource: "",
            profile,
            executable: f.executable,
            providerLaunch: { command: f.executable, args: [], env: f.env },
          }),
          (error: Error) => {
            assert.match(error.message, /reserves the "desktop" profile for DSH Desktop/);
            assert.ok(error.message.includes(path.join(f.home, "profiles", "desktop", "cordis.patch.yml")));
            assert.ok(error.message.includes(path.join(target, "cordis.patch.yml")));
            assert.match(error.message, /PASEO_DSH_DIRECT_PROFILE/);
            assert.match(error.message, /PASEO_DSH_PROFILE/);
            return true;
          },
        );
        await assert.rejects(stat(f.log));
      };
      const defaultProfile = path.join(f.home, "profiles", DEFAULT_PROFILE);
      await check("desktop", defaultProfile);
      await assert.rejects(stat(path.join(f.home, "profiles", "desktop")));
      const desktop = path.join(f.home, "profiles", "desktop");
      await mkdir(desktop, { recursive: true });
      await writeFile(path.join(desktop, "package.json"), "{}");
      await check("desktop", defaultProfile);
      await check(" Desktop ", defaultProfile);
      assert.equal(await readFile(path.join(desktop, "package.json"), "utf8"), "{}");
      const legacy = path.join(f.home, "profiles", "paseo");
      await mkdir(legacy, { recursive: true });
      await writeFile(path.join(legacy, "package.json"), JSON.stringify({
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
      }));
      await check("Desktop", legacy);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
});
