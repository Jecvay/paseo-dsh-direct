import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { launchDshBridge, type DshBridge } from "./bridge-client.js";
import { DSH_BRIDGE_SOURCE } from "./generated-bridge.js";

// Uses the installed DSH with a temporary home. No model request or real profile write.
test("native DSH updates delegation policy in a running session and preserves settings across restarts", {
  skip: process.env.DSH_SETTINGS_E2E !== "1",
  timeout: 120_000,
}, async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-subagent-settings-e2e-"));
  const profile = path.join(home, "profiles", "paseo");
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, "package.json"), JSON.stringify({
    name: "dsh-profile-paseo", private: true, dependencies: {},
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
  }));
  await writeFile(path.join(profile, "cordis.yml"), "[]\n");
  // Invoke the real delegation tool on the open parent with an unregistered
  // route. Both policy states reject it before any child or model can start.
  const probe = path.join(profile, "probe.mjs");
  await writeFile(probe, `
    export const inject = ["commands", "tools"];
    export function apply(ctx) {
      ctx.commands.register({
        definitionId: "paseo-test-probe", name: "probe", description: "Probe delegation policy",
        async handler({ agent, signal }) {
          const args = { description: "Inspect route admission", prompt: "Unused", provider: "paseo-test-missing", model: "missing" };
          const { results } = await ctx.tools.execute({
            agent, signal, calls: [{ type: "tool-call", id: crypto.randomUUID(), name: "subagent", arguments: JSON.stringify(args) }],
          });
          const result = results[0].result;
          return { kind: "success", text: result.content.map(block => block.text).join(" ") };
        },
      });
    }
  `);
  await writeFile(path.join(profile, "cordis.patch.yml"), JSON.stringify([{ insert: [{ id: "probe", name: probe }] }]));
  const bridges: DshBridge[] = [];
  const executable = process.env.PASEO_DSH_EXECUTABLE?.trim() || "dsh";
  const launchEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|DSH_|PASEO_|^XDG_|^AWS_|^AZURE_|^GOOGLE_|^OPENAI_|^ANTHROPIC_|^DEEPSEEK_|^SSH_AUTH_SOCK$|^GPG_AGENT_INFO$|PROXY/i.test(key)) continue;
    if (/^(home|userprofile)$/i.test(key)) continue;
    launchEnv[key] = value;
  }
  Object.assign(launchEnv, {
    HOME: home, USERPROFILE: home, DSH_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    DEEPSEEK_API_KEY: "test-key-no-requests",
  });
  const open = async () => {
    const bridge = await launchDshBridge({
      bridgeSource: DSH_BRIDGE_SOURCE,
      profile: "paseo",
      providerLaunch: { command: executable, args: [], env: launchEnv },
      startupTimeoutMs: 30_000,
    });
    bridges.push(bridge);
    return bridge;
  };
  try {
    const first = await open();
    const initial = await first.request("subagent.settings.read", {});
    assert.equal(initial.supported, true);
    assert.equal(initial.initialized, true);
    assert.equal(initial.selection.enabled, true);
    assert.ok(initial.models.length > 0);
    assert.equal(initial.selection.allowedModels.length, initial.models.length);
    const session = await first.request("session.open", { cwd: home });
    const alternate = first.initialized.catalog.models.find(route =>
      (route.provider !== session.model?.provider || route.model !== session.model?.model) && route.reasoningEfforts?.length);
    assert.ok(alternate, "the RC web profile advertises a second route with selectable effort");
    const model = { provider: alternate.provider, model: alternate.model, reasoningEffort: alternate.reasoningEfforts!.at(-1)!.id };
    const configured = await first.request("session.configure", { sessionId: session.sessionId, model });
    assert.deepEqual(configured.model, model);
    const inspect = async (bridge: DshBridge) => {
      const result = await bridge.request("session.command", { sessionId: session.sessionId, name: "probe", arguments: "" });
      assert.equal(result.kind, "success", result.text);
      assert.match(result.text ?? "", /is not allowed by the current subagent model selection setting/);
      return result.text!;
    };
    assert.doesNotMatch(await inspect(first), /limited to the parent route/);

    const second = await open();
    const reloaded = await second.request("subagent.settings.read", {});
    assert.equal(reloaded.revision, initial.revision, "revision survives bridge restart");
    const disabled = await second.request("subagent.settings.save", {
      profile: "paseo", revision: initial.revision,
      selection: { enabled: false, allowedModels: [] },
    });
    assert.equal(disabled.selection.enabled, false);
    await assert.rejects(second.request("subagent.settings.save", {
      profile: "paseo", revision: initial.revision, selection: initial.selection,
    }), /changed|revision/i);
    // The settings UI saves through a separate bridge. Allow the web profile's
    // configuration watcher to propagate the saved selection to the live Agent.
    const deadline = Date.now() + 20_000;
    let diagnostic = await inspect(first);
    while (!diagnostic.includes("limited to the parent route") && Date.now() < deadline) {
      await delay(250);
      diagnostic = await inspect(first);
    }
    assert.match(diagnostic, /limited to the parent route/);
    await first.request("session.close", { sessionId: session.sessionId });
    await first.close();
    await second.close();

    const third = await open();
    const final = await third.request("subagent.settings.read", {});
    assert.deepEqual(final.selection, { enabled: false, allowedModels: [] });
    const resumed = await third.request("session.open", { sessionId: session.sessionId, resume: true, cwd: home });
    assert.equal(resumed.sessionId, session.sessionId);
    assert.deepEqual(resumed.model, model);
    assert.match(await inspect(third), /limited to the parent route/);
    await third.request("session.close", { sessionId: session.sessionId });
    await third.close();

    // A profile with only a default child route explicitly configured must
    // keep the upstream default for authorization of explicit selections.
    await writeFile(path.join(profile, "cordis.patch.yml"), JSON.stringify([{
      id: "subagent-model-selection-settings", config: { defaultModel: { provider: model.provider, model: model.model } },
    }]));
    const fourth = await open();
    const configuredDefault = await fourth.request("subagent.settings.read", {});
    assert.equal(configuredDefault.initialized, true);
    assert.deepEqual(configuredDefault.selection, { enabled: false, allowedModels: [] });
  } finally {
    await Promise.allSettled(bridges.map(bridge => bridge.close()));
    await rm(home, { recursive: true, force: true });
  }
});
