import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveDshLaunch } from "./bridge-client.js";
import {
  currentDshConfigured,
  mergeDshConfigured,
  parseStartupTimeoutSeconds,
  readDshSettings,
  type DshSettingsSource,
} from "./dsh-config.js";
import type { DshSettingsValues } from "../shared/settings.js";
import { DEFAULT_PROFILE, LEGACY_PROFILE } from "../shared/profile.js";

const launch = { command: "/paseo/dsh", args: ["--flag"] };

/** The executable `status()` and `createBridge` end up with for these inputs. */
const effectiveExecutable = (
  env: Record<string, string>,
  settings: { executable?: string } | undefined,
  paseoLaunch?: typeof launch,
) => resolveDshLaunch(mergeDshConfigured(env, settings).executable, paseoLaunch);

describe("dsh executable precedence", () => {
  it("prefers PASEO_DSH_EXECUTABLE over the setting, Paseo's launch and the default", () => {
    assert.deepEqual(effectiveExecutable({ PASEO_DSH_EXECUTABLE: "/env/dsh" }, { executable: "/set/dsh" }, launch), {
      command: "/env/dsh",
      args: [],
    });
  });

  it("prefers the setting over Paseo's launch", () => {
    assert.deepEqual(effectiveExecutable({}, { executable: " /set/dsh " }, launch), { command: "/set/dsh", args: [] });
  });

  it("prefers Paseo's launch (with its arguments) over the default", () => {
    assert.deepEqual(effectiveExecutable({}, undefined, launch), { command: "/paseo/dsh", args: ["--flag"] });
  });

  it("falls back to dsh on PATH", () => {
    assert.deepEqual(effectiveExecutable({}, undefined), { command: "dsh", args: [] });
  });

  it("treats blank values as unset at every step", () => {
    assert.deepEqual(effectiveExecutable({ PASEO_DSH_EXECUTABLE: "  " }, { executable: "" }, launch), {
      command: "/paseo/dsh",
      args: ["--flag"],
    });
    assert.deepEqual(effectiveExecutable({ PASEO_DSH_EXECUTABLE: " " }, { executable: "/set/dsh" }), {
      command: "/set/dsh",
      args: [],
    });
  });
});

describe("dsh profile precedence", () => {
  it("prefers the plugin-owned variable, then the earlier generic name, then the setting", () => {
    assert.equal(
      mergeDshConfigured({ PASEO_DSH_DIRECT_PROFILE: "env", PASEO_DSH_PROFILE: "legacy" }, { profile: "set" }).profile,
      "env",
    );
    assert.equal(
      mergeDshConfigured({ PASEO_DSH_DIRECT_PROFILE: " ", PASEO_DSH_PROFILE: " legacy " }, { profile: "set" }).profile,
      "legacy",
    );
    assert.equal(mergeDshConfigured({ PASEO_DSH_PROFILE: "legacy" }, undefined).profile, "legacy");
    assert.equal(mergeDshConfigured({ PASEO_DSH_PROFILE: " " }, { profile: "set" }).profile, "set");
    assert.equal(
      mergeDshConfigured({ PASEO_DSH_DIRECT_PROFILE: " ", PASEO_DSH_PROFILE: " " }, { profile: "set" }).profile,
      "set",
    );
    assert.equal(mergeDshConfigured({ PASEO_DSH_DIRECT_PROFILE: " " }, { profile: " set " }).profile, "set");
    assert.equal(mergeDshConfigured({}, { profile: "" }).profile, undefined);
    assert.equal(mergeDshConfigured({}, undefined).profile, undefined);
  });

  it("fills the effective default profile when neither source names one", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-config-"));
    try {
      const source: DshSettingsSource = { read: async () => ({ status: "ready", values: {} }) };
      const configured = await currentDshConfigured({ DSH_HOME: home }, source);
      assert.equal(configured.profile, DEFAULT_PROFILE);
      assert.equal(configured.profileIsDefault, true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("resolves the default in the environment the bridge launches with", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-launch-home-"));
    try {
      const legacy = path.join(home, "profiles", LEGACY_PROFILE);
      await mkdir(legacy, { recursive: true });
      await writeFile(path.join(legacy, "package.json"), JSON.stringify({
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
      }));
      const source: DshSettingsSource = { read: async () => ({ status: "ready", values: {} }) };
      const configured = await currentDshConfigured({ DSH_HOME: home }, source);
      assert.equal(configured.profile, LEGACY_PROFILE);
      assert.equal(configured.profileIsDefault, true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("leaves an explicit profile as the effective one without consulting the default lookup", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-dsh-explicit-"));
    const lines: string[] = [];
    try {
      const legacy = path.join(home, "profiles", LEGACY_PROFILE);
      await mkdir(legacy, { recursive: true });
      // A foreign composition would warn if the explicit name did not skip the lookup.
      await writeFile(path.join(legacy, "package.json"), JSON.stringify({
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "dsh-paseo-bridge"] } },
      }));
      const source: DshSettingsSource = { read: async () => ({ status: "ready", values: { profile: "named" } }) };
      const configured = await currentDshConfigured({ DSH_HOME: home }, source, (line) => lines.push(line));
      assert.equal(configured.profile, "named");
      assert.equal(configured.profileIsDefault, undefined);
      assert.deepEqual(lines, []);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("reading the settings", () => {
  const source = (state: Awaited<ReturnType<DshSettingsSource["read"]>>): DshSettingsSource => ({ read: async () => state });

  it("returns the values of ready settings", async () => {
    const lines: string[] = [];
    assert.deepEqual(await readDshSettings(source({ status: "ready", values: { profile: "p" } }), (l) => lines.push(l)), { profile: "p" });
    assert.deepEqual(lines, []);
  });

  it("treats invalid settings as unset and writes one warning line", async () => {
    const lines: string[] = [];
    assert.equal(await readDshSettings(source({ status: "invalid", error: "bad" }), (l) => lines.push(l)), undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /invalid.*bad/);
  });

  it("treats a failing read as unset", async () => {
    const lines: string[] = [];
    const failing: DshSettingsSource = { read: async () => Promise.reject(new Error("rpc down")) };
    assert.equal(await readDshSettings(failing, (l) => lines.push(l)), undefined);
    assert.equal(lines.length, 1);
  });

  it("re-reads on every call so a changed setting applies to the next launch", async () => {
    let values = { profile: "one" };
    const live: DshSettingsSource = { read: async () => ({ status: "ready", values }) };
    assert.equal((await currentDshConfigured({}, live)).profile, "one");
    values = { profile: "two" };
    assert.equal((await currentDshConfigured({}, live)).profile, "two");
  });
});

describe("startup timeout", () => {
  it("parses whole seconds into milliseconds and treats blank as unset", () => {
    assert.deepEqual(parseStartupTimeoutSeconds(undefined), {});
    assert.deepEqual(parseStartupTimeoutSeconds(""), {});
    assert.deepEqual(parseStartupTimeoutSeconds("  "), {});
    assert.deepEqual(parseStartupTimeoutSeconds("1"), { milliseconds: 1_000 });
    assert.deepEqual(parseStartupTimeoutSeconds(" 45 "), { milliseconds: 45_000 });
    assert.deepEqual(parseStartupTimeoutSeconds("600"), { milliseconds: 600_000 });
  });

  it("rejects non-numeric and out-of-range values with a reason", () => {
    for (const text of ["45s", "4.5", "-3", "0", "601", "abc"]) {
      const parsed = parseStartupTimeoutSeconds(text);
      assert.equal(parsed.milliseconds, undefined, text);
      assert.match(parsed.problem!, /startup timeout/, text);
    }
  });

  it("merges the setting into the configured timeout and leaves it unset when invalid", () => {
    assert.equal(mergeDshConfigured({}, { startupTimeoutSeconds: "30" }).startupTimeoutMs, 30_000);
    assert.equal(mergeDshConfigured({}, { startupTimeoutSeconds: "0" }).startupTimeoutMs, undefined);
    assert.equal(mergeDshConfigured({}, { startupTimeoutSeconds: "x" }).startupTimeoutMs, undefined);
    assert.equal(mergeDshConfigured({}, undefined).startupTimeoutMs, undefined);
    assert.equal(mergeDshConfigured({}, { startupTimeoutSeconds: "30" }).profile, undefined);
  });

  it("keeps the other values and warns once for a rejected timeout", async () => {
    const lines: string[] = [];
    const source = (values: DshSettingsValues): DshSettingsSource => ({ read: async () => ({ status: "ready", values }) });
    const configured = await currentDshConfigured(
      {},
      source({ profile: "p", startupTimeoutSeconds: "nope" }),
      (line) => lines.push(line),
    );
    assert.equal(configured.profile, "p");
    assert.equal(configured.startupTimeoutMs, undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /startup timeout/i);
    assert.ok(!lines[0]!.includes("nope"), "diagnostics must not echo invalid setting text");
  });
});

describe("Agent Teams default", () => {
  it("merges the settings-screen boolean and leaves it unset when absent", () => {
    assert.equal(mergeDshConfigured({}, { agentTeamsDefault: true }).agentTeamsDefault, true);
    assert.equal(mergeDshConfigured({}, { agentTeamsDefault: false }).agentTeamsDefault, false);
    assert.equal(mergeDshConfigured({}, { profile: "p" }).agentTeamsDefault, undefined);
    assert.equal(mergeDshConfigured({}, undefined).agentTeamsDefault, undefined);
  });
});
