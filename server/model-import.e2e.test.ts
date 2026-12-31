import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { launchDshBridge, type DshBridge } from "./bridge-client.js";
import { DSH_BRIDGE_SOURCE } from "./generated-bridge.js";
import { createModelImportAccess } from "./model-import.js";

// Uses the installed DSH with a temporary home. No model request or real profile write.
test("real DSH previews, imports, refreshes and preserves existing session models", {
  skip: process.env.DSH_MODEL_IMPORT_E2E !== "1",
  timeout: 180_000,
}, async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-model-import-e2e-"));
  const profile = path.join(home, "profiles", "paseo");
  const desktop = path.join(home, "profiles", "desktop");
  await Promise.all([mkdir(profile, { recursive: true }), mkdir(desktop, { recursive: true })]);
  await writeFile(path.join(profile, "package.json"), JSON.stringify({
    name: "dsh-profile-paseo", private: true, dependencies: {},
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } },
  }));
  await writeFile(path.join(profile, "cordis.yml"), "[]\n");
  const targetPatch = path.join(profile, "cordis.patch.yml");
  await writeFile(targetPatch, `# keep this comment
- id: llm-pi-ai
  config:
    providers:
      existing:
        displayName: Existing
        apiKeyEnv: EXISTING_KEY
        api: openai-completions
        baseURL: https://existing.example.test/v1
        models:
          - id: existing-model
            name: Existing Model
            contextWindow: 32000
            maxTokens: 4096
      conflict:
        displayName: Conflict Target
        apiKeyEnv: EXISTING_KEY
        api: openai-completions
        baseURL: https://old.example.test/v1
        models:
          - id: conflict-model
            name: Conflict Model
            contextWindow: 16000
            maxTokens: 2048
- id: agent-default-model
  config: { provider: existing, model: existing-model }
- id: subagent-model-selection-settings
  config:
    enabled: false
    allowedModels: []
- id: session-title-llm
  disabled: true
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
`);
  const desktopPatch = path.join(desktop, "cordis.patch.yml");
  await writeFile(desktopPatch, `- id: llm-pi-ai
  config:
    providers:
      kimi:
        displayName: Kimi Import
        apiKeyEnv: KIMI_TEST_KEY
        api: openai-completions
        baseURL: https://api.example.test/v1
        models:
          - id: kimi-k2
            name: Kimi K2
            contextWindow: 131072
            maxTokens: 8192
          - id: kimi-vision
            name: Kimi Vision
            contextWindow: 131072
            maxTokens: 8192
            input: [text, image]
      stored:
        displayName: Stored Key
        apiKeyEnv: FILE_TEST_KEY
        api: openai-completions
        baseURL: https://stored.example.test/v1
        models:
          - id: stored-model
      missing:
        displayName: Missing Key
        apiKeyEnv: MISSING_TEST_KEY
        api: openai-completions
        baseURL: https://missing.example.test/v1
        models:
          - id: missing-model
      conflict:
        displayName: Conflict Source
        apiKeyEnv: EXISTING_KEY
        api: openai-completions
        baseURL: https://new.example.test/v1
        models:
          - id: conflict-model
            name: Conflict Model
            contextWindow: 16000
            maxTokens: 2048
      existing:
        displayName: Existing
        apiKeyEnv: EXISTING_KEY
        api: openai-completions
        baseURL: https://existing.example.test/v1
        models:
          - id: existing-model
            name: Existing Model
            contextWindow: 64000
            maxTokens: 4096
      invalid:
        displayName: Invalid Source
        apiKeyEnv: EXISTING_KEY
        api: openai-completions
        baseURL: https://invalid.example.test/v1
        maxRetries: 3
        models:
          - id: invalid-model
`);
  await writeFile(path.join(home, ".credentials.yaml"), "version: 1\nrefs:\n  FILE_TEST_KEY: test-file-value\n", { mode: 0o600 });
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
    KIMI_TEST_KEY: "test-kimi-value",
    EXISTING_KEY: "test-existing-value",
  });
  const bridges: DshBridge[] = [];
  const open = async (lightweight: boolean): Promise<DshBridge> => {
    const bridge = await launchDshBridge({
      bridgeSource: DSH_BRIDGE_SOURCE,
      profile: "paseo",
      providerLaunch: { command: executable, args: [], env: launchEnv },
      startupTimeoutMs: 30_000,
      lightweight,
    });
    bridges.push(bridge);
    return bridge;
  };
  const sourceBefore = await readFile(desktopPatch, "utf8");
  const targetBefore = await readFile(targetPatch, "utf8");
  let existingSessionId: string | undefined;
  try {
    // Existing session opened before the import keeps its recorded model afterwards.
    const before = await open(false);
    const initialCatalog = before.initialized.catalog.models.map((model) => model.id);
    assert.ok(initialCatalog.includes("existing/existing-model"), JSON.stringify(initialCatalog));
    assert.ok(!initialCatalog.includes("kimi/kimi-k2"), JSON.stringify(initialCatalog));
    const opened = await before.request("session.open", { cwd: home });
    existingSessionId = opened.sessionId;
    assert.deepEqual(opened.model, { provider: "existing", model: "existing-model" });
    await before.request("session.close", { sessionId: existingSessionId });
    assert.equal(await readFile(targetPatch, "utf8"), targetBefore, "opening a normal bridge must not rewrite a configured profile");
    await before.close();

    const access = createModelImportAccess({
      target: async () => ({ configured: { profile: "paseo" } }),
      open: async () => open(true),
    });
    const preview = await access.preview();
    assert.equal(preview.supported, true, preview.reason);
    assert.equal(preview.sourceAvailable, true, preview.sourceReason);
    assert.equal(await readFile(targetPatch, "utf8"), targetBefore, "preview must not modify the target profile");
    assert.equal(await readFile(desktopPatch, "utf8"), sourceBefore, "preview must not modify the Desktop profile");
    const byId = new Map(preview.providers.map((provider) => [provider.id, provider]));
    assert.equal(byId.get("kimi")?.status, "new");
    assert.equal(byId.get("kimi")?.endpoint, "https://api.example.test");
    assert.deepEqual(byId.get("kimi")?.credential, { status: "configured" });
    assert.deepEqual(byId.get("stored")?.credential, { status: "configured" });
    assert.deepEqual(byId.get("missing")?.credential, { status: "missing" });
    assert.equal(byId.get("conflict")?.status, "unsupported");
    assert.equal(byId.get("conflict")?.conflict, "provider");
    assert.equal(byId.get("existing")?.status, "conflict");
    assert.equal(byId.get("existing")?.conflict, "model");
    assert.equal(byId.get("invalid")?.status, "new");
    assert.equal(JSON.stringify(preview).includes("test-kimi-value"), false);
    assert.equal(JSON.stringify(preview).includes("test-file-value"), false);
    assert.equal(JSON.stringify(preview).includes("test-existing-value"), false);

    // A provider conflict cannot overwrite the existing route even with confirmation.
    await assert.rejects(
      access.apply({
        profile: "paseo",
        revision: preview.revision,
        selection: [{ id: "conflict", models: ["conflict-model"], overwrite: true }],
      }),
      /model-import-conflict:/,
    );
    assert.equal(await readFile(targetPatch, "utf8"), targetBefore);

    // A source config rejected by the target DSH schema leaves the profile untouched.
    await assert.rejects(
      access.apply({
        profile: "paseo",
        revision: preview.revision,
        selection: [{ id: "invalid", models: ["invalid-model"] }],
      }),
      /model-import-failed:/,
    );
    assert.equal(await readFile(targetPatch, "utf8"), targetBefore);

    // Confirm the model conflict and import the new provider in one edit.
    const applied = await access.apply({
      profile: "paseo",
      revision: preview.revision,
      selection: [
        { id: "kimi", models: ["kimi-k2", "kimi-vision"] },
        { id: "existing", models: ["existing-model"], overwrite: true },
      ],
    });
    assert.deepEqual(applied, {
      changed: true, addedProviders: 1, updatedProviders: 1, addedModels: 2, replacedModels: 1,
    });
    const targetAfter = await readFile(targetPatch, "utf8");
    assert.equal(await readFile(desktopPatch, "utf8"), sourceBefore, "import must never modify the Desktop profile");
    assert.match(targetAfter, /# keep this comment/);
    assert.match(targetAfter, /agent-default-model/);
    assert.match(targetAfter, /kimi-k2/);
    assert.match(targetAfter, /old\.example\.test/);
    assert.doesNotMatch(targetAfter, /new\.example\.test/);
    assert.match(targetAfter, /existing-model/);
    assert.match(targetAfter, /contextWindow: 64000/);

    // Repeated import with a fresh preview is a no-op.
    const repeatedPreview = await access.preview();
    const repeated = await access.apply({
      profile: "paseo",
      revision: repeatedPreview.revision,
      selection: [{ id: "kimi", models: ["kimi-k2", "kimi-vision"] }],
    });
    assert.equal(repeated.changed, false);
    assert.equal(await readFile(targetPatch, "utf8"), targetAfter);

    // A concurrent target edit after preview is rejected as stale.
    const stalePreview = await access.preview();
    await writeFile(targetPatch, `${await readFile(targetPatch, "utf8")}\n# external edit\n`);
    const edited = await readFile(targetPatch, "utf8");
    await assert.rejects(
      access.apply({
        profile: "paseo",
        revision: stalePreview.revision,
        selection: [{ id: "kimi", models: ["kimi-k2"] }],
      }),
      /model-import-stale:/,
    );
    assert.equal(await readFile(targetPatch, "utf8"), edited);

    // A home-patch override disables import instead of writing the shared file.
    const homePatch = path.join(home, "cordis.patch.yml");
    await writeFile(homePatch, `- id: llm-pi-ai\n  config:\n    providers: {}\n`);
    const blocked = await access.preview();
    assert.equal(blocked.supported, false);
    assert.match(blocked.reason ?? "", /shared DSH home patch/);
    await rm(homePatch);
    await access.dispose();

    // A new lightweight-normal bridge sees imported models; the old session keeps its model.
    await writeFile(targetPatch, edited.replace(/\n# external edit\n$/, "\n"));
    const after = await open(false);
    const catalog = after.initialized.catalog.models.map((model) => model.id);
    assert.ok(catalog.includes("kimi/kimi-k2"), JSON.stringify(catalog));
    assert.ok(catalog.includes("kimi/kimi-vision"), JSON.stringify(catalog));
    assert.ok(catalog.includes("conflict/conflict-model"), JSON.stringify(catalog));
    const resumed = await after.request("session.open", {
      cwd: home,
      sessionId: existingSessionId,
      resume: true,
    });
    assert.deepEqual(resumed.model, { provider: "existing", model: "existing-model" });
    await after.request("session.close", { sessionId: resumed.sessionId });
    const fresh = await after.request("session.open", {
      cwd: home,
      model: { provider: "kimi", model: "kimi-k2" },
    });
    assert.deepEqual(fresh.model, { provider: "kimi", model: "kimi-k2" });
    await after.request("session.close", { sessionId: fresh.sessionId });
    await after.close();
  } finally {
    await Promise.allSettled(bridges.map((bridge) => bridge.close()));
    await rm(home, { recursive: true, force: true });
  }
});
