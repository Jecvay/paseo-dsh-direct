import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostContext, HostServices } from "./host.js";
import { ModelImport } from "./model-import.js";

const parseJsonPatch = (text: string): unknown => (text.trim() ? JSON.parse(text) : undefined);

function providerConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    displayName: "Kimi",
    apiKeyEnv: "KIMI_KEY",
    api: "openai-completions",
    baseURL: "https://api.moonshot.cn/v1",
    models: [
      { id: "kimi-k2", name: "Kimi K2", contextWindow: 131072, maxTokens: 8192 },
      { id: "kimi-vision", name: "Kimi Vision", contextWindow: 131072, maxTokens: 8192, input: ["text", "image"] },
    ],
    ...overrides,
  };
}

function targetEntries(raw: Record<string, unknown>): unknown[] {
  return [
    { id: "permission", config: { preset: "default" } },
    { id: "llm-pi-ai", config: raw },
  ];
}

async function fixture(options: {
  providers?: Record<string, unknown>;
  source?: Record<string, unknown> | string;
  credentials?: HostServices["credentials"];
  homePatch?: unknown;
  targetPatch?: string;
  llm?: HostServices["llm"];
} = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-model-import-"));
  const targetDir = path.join(home, "profiles", "paseo");
  const desktopDir = path.join(home, "profiles", "desktop");
  await Promise.all([mkdir(targetDir, { recursive: true }), mkdir(desktopDir, { recursive: true })]);
  const targetPath = path.join(targetDir, "cordis.patch.yml");
  const sourcePath = path.join(desktopDir, "cordis.patch.yml");
  const homePatchPath = path.join(home, "cordis.patch.yml");
  let raw: Record<string, unknown> = { providers: structuredClone(options.providers ?? {}) };
  let writes = 0;
  let beforeEdit: (() => void | Promise<void>) | undefined;
  const rewriteTarget = async () => {
    await writeFile(targetPath, options.targetPatch ?? JSON.stringify(targetEntries(raw), null, 2));
  };
  await rewriteTarget();
  if (options.source !== undefined) {
    await writeFile(
      sourcePath,
      typeof options.source === "string"
        ? options.source
        : JSON.stringify([{ id: "llm-pi-ai", config: { providers: options.source } }], null, 2),
    );
  }
  if (options.homePatch !== undefined) {
    await writeFile(homePatchPath, JSON.stringify(options.homePatch, null, 2));
  }
  const entry = {
    options: { id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai", get config() { return raw; } },
  };
  const editor: NonNullable<HostServices["configEditor"]> = {
    configuration: () => [{ entry }],
    async edit(selected, change) {
      assert.equal(selected, entry);
      await beforeEdit?.();
      raw = change(structuredClone(raw));
      writes++;
      await rewriteTarget();
    },
  };
  const profileContext = { name: "paseo", home, dir: targetDir, patchPath: targetPath };
  const services: Partial<HostServices> = {
    configEditor: editor,
    credentials: options.credentials,
    profileContext,
    llm: options.llm ?? { listProviders: () => [], listModels: async () => [] },
  };
  const ctx = { get: (name: keyof HostServices) => services[name] } as unknown as HostContext;
  const subject = new ModelImport(ctx, "paseo", { parseEntryYaml: parseJsonPatch });
  return {
    home,
    targetPath,
    sourcePath,
    homePatchPath,
    subject,
    get raw() { return raw; },
    get writes() { return writes; },
    async readTarget() { return readFile(targetPath, "utf8"); },
    async readSource() { return readFile(sourcePath, "utf8").catch(() => undefined); },
    async writeSource(next: Record<string, unknown>) {
      await writeFile(sourcePath, JSON.stringify([{ id: "llm-pi-ai", config: { providers: next } }], null, 2));
    },
    async externalEdit(next: Record<string, unknown>, persist = true) {
      raw = next;
      if (persist) await rewriteTarget();
    },
    beforeEdit(callback: () => void | Promise<void>) { beforeEdit = callback; },
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

test("preview sanitizes endpoints, credentials and fields without touching target bytes", async (t) => {
  const ref = "MISFILED_SYNTHETIC_VALUE";
  const f = await fixture({
    providers: { existing: { api: "openai-completions", baseURL: "https://existing.test/v1", models: [{ id: "m" }] } },
    source: { kimi: providerConfig({ apiKeyEnv: ref, baseURL: "https://api.moonshot.cn/synthetic-path", defaultMaxTokens: 8192 }) },
    credentials: {
      async describe(actualRef) {
        assert.equal(actualRef, ref);
        return { configured: true, masked: "synthetic-masked-value" };
      },
    },
  });
  t.after(f.cleanup);
  const before = await f.readTarget();
  const preview = await f.subject.preview();
  assert.equal(preview.supported, true);
  assert.equal(preview.sourceAvailable, true);
  assert.notEqual(preview.revision, "");
  assert.equal(await f.readTarget(), before, "preview must not modify the active profile");
  assert.deepEqual((await f.readSource())?.includes("kimi"), true, "preview must keep the Desktop profile intact");
  const provider = preview.providers[0]!;
  assert.equal(provider.id, "kimi");
  assert.equal(provider.name, "Kimi");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.endpoint, "https://api.moonshot.cn");
  assert.equal(provider.status, "new");
  assert.equal(provider.hasCatalogModels, false);
  assert.deepEqual(provider.credential, { status: "configured" });
  assert.deepEqual(provider.models.map((model) => [model.id, model.status]), [
    ["kimi-k2", "new"],
    ["kimi-vision", "new"],
  ]);
  assert.deepEqual(provider.extraFields, ["defaultMaxTokens"]);
  assert.doesNotMatch(JSON.stringify(preview), /synthetic-path|synthetic-masked-value|MISFILED_SYNTHETIC_VALUE/);
  assert.equal(f.writes, 0);
});

test("preview reports missing Desktop configuration and credential states", async (t) => {
  const noSource = await fixture();
  t.after(noSource.cleanup);
  const missing = await noSource.subject.preview();
  assert.equal(missing.supported, true);
  assert.equal(missing.sourceAvailable, false);
  assert.match(missing.sourceReason ?? "", /DSH Desktop/);
  assert.deepEqual(missing.providers, []);

  const f = await fixture({
    source: {
      missing: providerConfig({ apiKeyEnv: "MISSING_KEY" }),
      unreadable: providerConfig({ apiKeyEnv: "UNREADABLE_KEY" }),
      stored: providerConfig({ apiKeyEnv: undefined, models: [{ id: "login-model" }] }),
      ambient: providerConfig({ apiKeyEnv: undefined, displayName: "Ambient", models: [{ id: "ambient-model" }] }),
      broken: providerConfig({ apiKeyEnv: undefined }),
    },
    credentials: {
      async describe(ref) {
        if (ref === "UNREADABLE_KEY") throw new Error("synthetic lookup error");
        return { configured: false };
      },
      async describeRecord(key) {
        if (key === "llm-pi-ai/broken") throw new Error("synthetic record error");
        return key === "llm-pi-ai/stored"
          ? { configured: true }
          : { configured: false };
      },
    },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  const byId = new Map(preview.providers.map((provider) => [provider.id, provider]));
  assert.deepEqual(byId.get("missing")?.credential, { status: "missing" });
  assert.deepEqual(byId.get("unreadable")?.credential, { status: "unknown" });
  assert.deepEqual(byId.get("stored")?.credential, { status: "stored-login" });
  assert.deepEqual(byId.get("ambient")?.credential, { status: "none" });
  assert.deepEqual(byId.get("broken")?.credential, { status: "unknown" });
});

test("preview marks unsupported providers without leaking literal secrets or expressions", async (t) => {
  const literalKey = "sk-live-should-never-appear";
  const expression = { __jsExpr: 'process.env.SECRET_TOKEN' };
  const f = await fixture({
    source: {
      expression: providerConfig({ headers: { "X-Custom": expression } }),
      literal: providerConfig({ apiKey: literalKey }),
      invalidRef: providerConfig({ apiKeyEnv: literalKey }),
      sensitiveHeader: providerConfig({ headers: { Authorization: `Bearer ${literalKey}` } }),
      customHeader: providerConfig({ headers: { "X-Synthetic": literalKey } }),
      urlSecret: providerConfig({ baseURL: `https://user:${literalKey}@gateway.test/v1` }),
      urlPathSecret: providerConfig({ baseURL: `https://gateway.test/api-key/${literalKey}/v1` }),
      urlQuery: providerConfig({ baseURL: `https://gateway.test/v1?deploy=${literalKey}` }),
      urlFragment: providerConfig({ baseURL: `https://gateway.test/v1#${literalKey}` }),
      emptyUserinfo: providerConfig({ baseURL: "https://@gateway.test/v1" }),
      emptyQuery: providerConfig({ baseURL: "https://gateway.test/v1?" }),
      emptyFragment: providerConfig({ baseURL: "https://gateway.test/v1#" }),
      invalidScheme: providerConfig({ baseURL: "ftp://gateway.test/v1" }),
      duplicateModels: providerConfig({ models: [{ id: "dup" }, { id: "dup" }] }),
      ok: providerConfig({ headers: {} }),
    },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  const byId = new Map(preview.providers.map((provider) => [provider.id, provider]));
  for (const id of [
    "expression", "literal", "invalidRef", "sensitiveHeader", "customHeader", "urlSecret", "urlPathSecret", "urlQuery", "urlFragment",
    "emptyUserinfo", "emptyQuery", "emptyFragment", "invalidScheme", "duplicateModels",
  ]) {
    assert.equal(byId.get(id)?.status, "unsupported", id);
    assert.deepEqual(byId.get(id)?.models, [], id);
    await assert.rejects(f.subject.apply({
      profile: "paseo", revision: preview.revision, selection: [{ id, models: ["kimi-k2"], overwrite: true }],
    }), /model-import-invalid:/);
  }
  assert.equal(byId.get("ok")?.status, "new");
  const serialized = JSON.stringify(preview);
  assert.equal(serialized.includes(literalKey), false);
  assert.equal(serialized.includes("SECRET_TOKEN"), false);
  assert.equal(f.writes, 0);
});

test("preview classifies imported, update, model conflict and provider conflict", async (t) => {
  const f = await fixture({
    providers: {
      same: providerConfig({ models: [{ id: "kimi-k2", name: "Kimi K2", contextWindow: 131072, maxTokens: 8192 }, { id: "kimi-vision", name: "Kimi Vision", contextWindow: 131072, maxTokens: 8192, input: ["text", "image"] }] }),
      update: providerConfig({ apiKeyEnv: "UPDATE_KEY", models: [{ id: "kimi-k2", name: "Kimi K2", contextWindow: 131072, maxTokens: 8192 }] }),
      modelConflict: providerConfig({ apiKeyEnv: "CONFLICT_KEY", displayName: "Kimi", models: [{ id: "kimi-k2", name: "Kimi K2", contextWindow: 999 }] }),
      providerConflict: providerConfig({ apiKeyEnv: "PROVIDER_KEY", displayName: "Kimi", baseURL: "https://other.test/v1" }),
    },
    source: {
      same: providerConfig(),
      update: providerConfig({ apiKeyEnv: "UPDATE_KEY", displayName: "Kimi" }),
      modelConflict: providerConfig({ apiKeyEnv: "CONFLICT_KEY" }),
      providerConflict: providerConfig({ apiKeyEnv: "PROVIDER_KEY" }),
    },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  const byId = new Map(preview.providers.map((provider) => [provider.id, provider]));
  assert.equal(byId.get("same")?.status, "imported");
  assert.equal(byId.get("update")?.status, "update");
  assert.deepEqual(byId.get("update")?.models.map((model) => [model.id, model.status]), [["kimi-k2", "same"], ["kimi-vision", "new"]]);
  assert.equal(byId.get("modelConflict")?.status, "conflict");
  assert.equal(byId.get("modelConflict")?.conflict, "model");
  assert.equal(byId.get("providerConflict")?.status, "unsupported");
  assert.equal(byId.get("providerConflict")?.conflict, "provider");
});

test("catalog providers include omitted models and empty model lists", async (t) => {
  const f = await fixture({
    providers: {
      sameCatalog: { api: "openai-completions", apiKeyEnv: "KEY", models: [{ id: "m" }] },
    },
    source: {
      omitted: { api: "openai-completions", apiKeyEnv: "KEY" },
      empty: { api: "openai-completions", apiKeyEnv: "KEY", models: [] },
      sameCatalog: { api: "openai-completions", apiKeyEnv: "KEY", models: [] },
    },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  const byId = new Map(preview.providers.map((provider) => [provider.id, provider]));
  assert.equal(byId.get("omitted")?.hasCatalogModels, true);
  assert.equal(byId.get("omitted")?.status, "new");
  assert.equal(byId.get("empty")?.hasCatalogModels, true);
  assert.equal(byId.get("empty")?.status, "new");
  assert.equal(byId.get("sameCatalog")?.hasCatalogModels, true);
  assert.equal(byId.get("sameCatalog")?.status, "unsupported");
  assert.equal(byId.get("sameCatalog")?.conflict, "provider");
});

test("apply adds selected models, preserves unrelated config, and repeated import is a no-op", async (t) => {
  const f = await fixture({
    providers: { existing: { api: "openai-completions", baseURL: "https://existing.test/v1", models: [{ id: "m" }] } },
    source: { kimi: providerConfig() },
  });
  t.after(f.cleanup);
  const sourceBefore = await f.readSource();
  const preview = await f.subject.preview();
  const result = await f.subject.apply({
    profile: "paseo",
    revision: preview.revision,
    selection: [{ id: "kimi", models: ["kimi-k2"] }],
  });
  assert.deepEqual(result, {
    changed: true, addedProviders: 1, updatedProviders: 0, addedModels: 1, replacedModels: 0,
  });
  const providers = f.raw.providers as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(providers), ["existing", "kimi"]);
  assert.deepEqual(
    (providers.kimi!.models as Array<{ id: string }>).map((model) => model.id),
    ["kimi-k2"],
  );
  assert.equal(providers.kimi!.displayName, "Kimi");
  assert.equal(providers.kimi!.apiKeyEnv, "KIMI_KEY");
  assert.equal(providers.existing!.api, "openai-completions");
  assert.equal(await f.readSource(), sourceBefore, "source Desktop file must stay unchanged");
  assert.match(await f.readTarget(), /"permission"/);
  assert.equal(f.writes, 1);

  const next = await f.subject.preview();
  const repeated = await f.subject.apply({
    profile: "paseo",
    revision: next.revision,
    selection: [{ id: "kimi", models: ["kimi-k2"] }],
  });
  assert.equal(repeated.changed, false);
  assert.equal(f.writes, 1, "an unchanged import must not rewrite the profile");
});

test("apply merges new models into an existing provider and keeps other models", async (t) => {
  const f = await fixture({
    providers: {
      kimi: providerConfig({
        apiKeyEnv: "KIMI_KEY",
        models: [
          { id: "kimi-k2", name: "Kimi K2", contextWindow: 131072, maxTokens: 8192 },
          { id: "manual-extra", name: "Manual", contextWindow: 8000 },
        ],
      }),
    },
    source: { kimi: providerConfig() },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  assert.equal(preview.providers[0]?.status, "update");
  const result = await f.subject.apply({
    profile: "paseo",
    revision: preview.revision,
    selection: [{ id: "kimi", models: ["kimi-k2", "kimi-vision"] }],
  });
  assert.deepEqual(result, {
    changed: true, addedProviders: 0, updatedProviders: 1, addedModels: 1, replacedModels: 0,
  });
  const models = ((f.raw.providers as Record<string, Record<string, unknown>>).kimi!.models as Array<{ id: string }>)
    .map((model) => model.id);
  assert.deepEqual(models, ["kimi-k2", "manual-extra", "kimi-vision"]);
});

test("model conflicts need confirmation and overwrite replaces only conflicting models", async (t) => {
  const f = await fixture({
    providers: {
      kimi: providerConfig({
        apiKeyEnv: "KIMI_KEY",
        models: [
          { id: "kimi-k2", name: "Kimi K2", contextWindow: 999 },
          { id: "manual-extra", name: "Manual", contextWindow: 8000 },
        ],
      }),
    },
    source: { kimi: providerConfig() },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  assert.equal(preview.providers[0]?.status, "conflict");
  assert.equal(preview.providers[0]?.conflict, "model");
  await assert.rejects(
    f.subject.apply({
      profile: "paseo",
      revision: preview.revision,
      selection: [{ id: "kimi", models: ["kimi-k2"] }],
    }),
    /model-import-conflict:/,
  );
  assert.equal(f.writes, 0);
  const overwritten = await f.subject.apply({
    profile: "paseo",
    revision: preview.revision,
    selection: [{ id: "kimi", models: ["kimi-k2"], overwrite: true }],
  });
  assert.deepEqual(overwritten, {
    changed: true, addedProviders: 0, updatedProviders: 1, addedModels: 0, replacedModels: 1,
  });
  const models = ((f.raw.providers as Record<string, Record<string, unknown>>).kimi!.models as Array<{ id: string; contextWindow: number }>);
  assert.deepEqual(models.map((model) => model.id), ["kimi-k2", "manual-extra"]);
  assert.equal(models[0]?.contextWindow, 131072);
  assert.equal(models[1]?.contextWindow, 8000);
});

test("provider conflicts reject overwrite and preserve the endpoint and every target model", async (t) => {
  const f = await fixture({
    providers: {
      keep: { api: "openai-completions", models: [{ id: "keep-model" }] },
      kimi: providerConfig({ apiKeyEnv: "KIMI_KEY", baseURL: "https://old.test/v1" }),
    },
    source: { kimi: providerConfig() },
  });
  t.after(f.cleanup);
  const before = await f.readTarget();
  const preview = await f.subject.preview();
  assert.equal(preview.providers[0]?.status, "unsupported");
  assert.equal(preview.providers[0]?.conflict, "provider");
  assert.match(preview.providers[0]?.reason ?? "", /different settings/);
  for (const overwrite of [false, true]) {
    await assert.rejects(f.subject.apply({
      profile: "paseo",
      revision: preview.revision,
      selection: [{ id: "kimi", models: ["kimi-vision"], overwrite }],
    }), /model-import-conflict:/);
  }
  assert.equal(f.writes, 0);
  assert.equal(await f.readTarget(), before);
});

test("catalog providers are imported as a whole without model selection", async (t) => {
  const f = await fixture({
    source: {
      catalog: { api: "openai-completions", apiKeyEnv: "KEY", displayName: "Catalog" },
    },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  assert.equal(preview.providers[0]?.hasCatalogModels, true);
  await assert.rejects(
    f.subject.apply({
      profile: "paseo",
      revision: preview.revision,
      selection: [{ id: "catalog", models: ["x"] }],
    }),
  /model-import-invalid:/);
  const result = await f.subject.apply({
    profile: "paseo",
    revision: preview.revision,
    selection: [{ id: "catalog" }],
  });
  assert.equal(result.changed, true);
  assert.equal((f.raw.providers as Record<string, Record<string, unknown>>).catalog!.models, undefined);
});

test("preview revisions reject source or target changes before writing", async (t) => {
  const f = await fixture({ source: { kimi: providerConfig() } });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  await f.writeSource({ kimi: providerConfig({ displayName: "Changed" }) });
  await assert.rejects(
    f.subject.apply({
      profile: "paseo",
      revision: preview.revision,
      selection: [{ id: "kimi", models: ["kimi-k2"] }],
    }),
  /model-import-stale:/);
  assert.equal(f.writes, 0);

  const second = await f.subject.preview();
  await f.externalEdit({ providers: { external: { api: "openai-completions", models: [{ id: "x" }] } } });
  await assert.rejects(
    f.subject.apply({
      profile: "paseo",
      revision: second.revision,
      selection: [{ id: "kimi", models: ["kimi-k2"] }],
    }),
  /model-import-stale:/);
  assert.equal(f.writes, 0);
});

test("home patch overrides, provider-row shadows and dynamic target config disable import safely", async (t) => {
  const override = await fixture({
    source: { kimi: providerConfig() },
    homePatch: [{ id: "llm-pi-ai", config: { providers: {} } }],
  });
  t.after(override.cleanup);
  assert.equal((await override.subject.preview()).supported, false);

  const row = await fixture({
    source: { kimi: providerConfig(), other: providerConfig({ apiKeyEnv: "OTHER_KEY" }) },
    homePatch: [{ insert: [{ id: "kimi-row", name: "@deepseek-ai/dsh-llm-pi-ai/provider", config: { provider: "kimi", api: "openai-completions" } }] }],
  });
  t.after(row.cleanup);
  const rowPreview = await row.subject.preview();
  assert.equal(rowPreview.supported, true);
  assert.equal(rowPreview.providers.find((provider) => provider.id === "kimi")?.status, "unsupported");
  assert.equal(rowPreview.providers.find((provider) => provider.id === "other")?.status, "new");

  const targetRow = await fixture({
    source: { kimi: providerConfig() },
    providers: { kimi: providerConfig() },
    targetPatch: JSON.stringify([
      { insert: [{ id: "local-row", name: "@deepseek-ai/dsh-llm-pi-ai/provider", config: { provider: "kimi", api: "openai-completions" } }] },
      { id: "llm-pi-ai", config: { providers: {} } },
    ]),
  });
  t.after(targetRow.cleanup);
  assert.equal((await targetRow.subject.preview()).providers.find((provider) => provider.id === "kimi")?.status, "unsupported");

  const dynamic = await fixture({
    source: { kimi: providerConfig() },
    providers: { existing: { api: "openai-completions", headers: { "X-Test": { __jsExpr: "process.env.X" } }, models: [{ id: "m" }] } },
  });
  t.after(dynamic.cleanup);
  const dynamicPreview = await dynamic.subject.preview();
  assert.equal(dynamicPreview.supported, false);
  assert.match(dynamicPreview.reason ?? "", /dynamic expression/);
});

test("providers occupied by another adapter or standalone row cannot be imported", async (t) => {
  const activeRoutes = ["other-adapter", "provider-row", "owned"].map((id) => ({ id }));
  const f = await fixture({
    providers: {
      "provider-row": providerConfig(),
      owned: providerConfig({ models: [{ id: "kimi-k2", name: "Kimi K2", contextWindow: 131072, maxTokens: 8192 }] }),
    },
    source: {
      "other-adapter": providerConfig(),
      "provider-row": providerConfig(),
      "constrained-dormant": providerConfig(),
      owned: providerConfig(),
    },
    llm: {
      listProviders: () => activeRoutes,
      listModels: async () => [],
      listConfigurableProviders: () => [
        { provider: "owned", settingsNs: "llm-pi-ai", settingsPath: ["providers", "owned"] },
        { provider: "provider-row", settingsNs: "some-row", settingsPath: [] },
        { provider: "constrained-dormant", settingsNs: "other-plugin", settingsPath: [] },
      ],
    },
  });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  assert.deepEqual(preview.providers.map(({ id, status }) => [id, status]), [
    ["other-adapter", "unsupported"], ["provider-row", "unsupported"],
    ["constrained-dormant", "unsupported"], ["owned", "update"],
  ]);
  f.beforeEdit(() => { activeRoutes.push({ id: "now-occupied" }); });
  await assert.rejects(f.subject.apply({
    profile: "paseo", revision: preview.revision, selection: [{ id: "owned", models: ["kimi-vision"] }],
  }), /model-import-stale:/);
  assert.equal(f.writes, 0);
});

test("source patch honors complete overrides and the composed order of standalone provider rows", async (t) => {
  const rowName = "@deepseek-ai/dsh-llm-pi-ai/provider";
  const f = await fixture({ source: JSON.stringify([
    { insert: [
      { id: "kimi-row", name: rowName, config: { ...providerConfig(), provider: "kimi", displayName: "Row" } },
      { id: "disabled-row", name: rowName, config: { ...providerConfig(), provider: "disabled" } },
    ] },
    { id: "llm-pi-ai", config: { providers: { superseded: providerConfig() } }, disabled: true },
    { id: "llm-pi-ai", config: { providers: { kimi: providerConfig(), dict: providerConfig() } } },
    { id: "llm-pi-ai", disabled: false },
    { id: "llm-pi-ai", name: "wrong-plugin", config: { providers: { wrong: providerConfig() } } },
    { id: "kimi-row", name: rowName, config: { ...providerConfig(), provider: "kimi", displayName: "Updated row" } },
    { id: "disabled-row", disabled: true },
    { id: "unknown-group", insert: [
      { name: rowName, config: { ...providerConfig(), provider: "nested" } },
    ] },
  ]) });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  assert.deepEqual(preview.providers.map(({ id, name, status }) => [id, name, status]), [
    ["kimi", "Updated row", "new"], ["dict", "Kimi", "new"], ["nested", "nested", "unsupported"],
  ]);
});

test("Desktop activation expressions never select a provider route", async (t) => {
  const rowName = "@deepseek-ai/dsh-llm-pi-ai/provider";
  const config = { providers: { kimi: providerConfig(), plain: providerConfig() } };
  const f = await fixture({ source: JSON.stringify([
    { id: "llm-pi-ai", config },
    { insert: [{ name: rowName, disabled: { __jsExpr: "true" }, config: { ...providerConfig(), provider: "kimi" } }] },
  ]) });
  t.after(f.cleanup);
  const rows = (await f.subject.preview()).providers;
  assert.equal(rows.find(({ id }) => id === "kimi")?.status, "unsupported");
  assert.equal(rows.find(({ id }) => id === "plain")?.status, "new");
  await writeFile(f.sourcePath, JSON.stringify([
    { id: "llm-pi-ai", disabled: { __jsExpr: "true" }, config },
  ]));
  assert.equal((await f.subject.preview()).sourceAvailable, false);
});

test("same source and target file is rejected", async (t) => {
  const f = await fixture({ source: { kimi: providerConfig() } });
  t.after(f.cleanup);
  await rm(f.targetPath);
  await symlink(f.sourcePath, f.targetPath);
  const preview = await f.subject.preview();
  assert.equal(preview.supported, false);
  assert.match(preview.reason ?? "", /points to the active profile/);
});

test("import preserves a target configuration managed by a symbolic link", async (t) => {
  const f = await fixture({ source: { kimi: providerConfig() } });
  t.after(f.cleanup);
  const original = await f.readTarget();
  const linked = path.join(f.home, "managed-patch.yml");
  await writeFile(linked, original);
  const preview = await f.subject.preview();
  await rm(f.targetPath);
  await symlink(linked, f.targetPath);
  assert.equal((await f.subject.preview()).supported, false);
  await assert.rejects(f.subject.apply({
    profile: "paseo", revision: preview.revision, selection: [{ id: "kimi", models: ["kimi-k2"] }],
  }), /model-import-stale:/);
  assert.equal(await readFile(linked, "utf8"), original);
  assert.equal(f.writes, 0);
});

test("BOM and CRLF Desktop patches parse, invalid UTF-8 and malformed YAML stay unavailable", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const patch = JSON.stringify([{ id: "llm-pi-ai", config: { providers: { kimi: providerConfig() } } }]).replace(/\n/g, "\r\n");
  await writeFile(f.sourcePath, `\uFEFF${patch}`);
  const bom = await f.subject.preview();
  assert.equal(bom.sourceAvailable, true);
  assert.equal(bom.providers[0]?.id, "kimi");

  await writeFile(f.sourcePath, Buffer.from([0xff, 0xfe, 0x00]));
  const encoding = await f.subject.preview();
  assert.equal(encoding.supported, true);
  assert.equal(encoding.sourceAvailable, false);
  assert.match(encoding.sourceReason ?? "", /UTF-8/);

  await writeFile(f.sourcePath, "{not a patch list");
  const malformed = await f.subject.preview();
  assert.equal(malformed.supported, true);
  assert.equal(malformed.sourceAvailable, false);
  assert.doesNotMatch(malformed.sourceReason ?? "", /not a patch list/);
});

test("write failures preserve the configuration and expose only fixed error codes", async (t) => {
  const f = await fixture({ source: { kimi: providerConfig() } });
  t.after(f.cleanup);
  const before = await f.readTarget();
  const preview = await f.subject.preview();
  f.beforeEdit(() => { throw new Error("raw DSH error with synthetic secret"); });
  await assert.rejects(
    f.subject.apply({
      profile: "paseo",
      revision: preview.revision,
      selection: [{ id: "kimi", models: ["kimi-k2"] }],
    }),
    (error: Error) =>
      error.message.startsWith("model-import-failed:") &&
      !error.message.includes("synthetic secret") &&
      !error.message.includes("raw DSH"),
  );
  assert.equal(f.writes, 0);
  assert.equal(await f.readTarget(), before);

});

test("changes while waiting for the editor lock abort import without a write", async (t) => {
  const cases = {
    home: async (f: Awaited<ReturnType<typeof fixture>>) => {
      const override = JSON.stringify([{ id: "llm-pi-ai", config: { providers: {} } }]);
      await writeFile(f.homePatchPath, override);
      // Loader still has the same raw config, even though the write layer changed.
      assert.equal(await readFile(f.homePatchPath, "utf8"), override);
    },
    target: async (f: Awaited<ReturnType<typeof fixture>>) => {
      await writeFile(f.targetPath, `${await f.readTarget()}\n`);
    },
    source: async (f: Awaited<ReturnType<typeof fixture>>) => {
      await f.writeSource({ kimi: providerConfig({ displayName: "Changed" }) });
    },
    raw: (f: Awaited<ReturnType<typeof fixture>>) => f.externalEdit({ providers: { external: {} } }, false),
    sameFile: async (f: Awaited<ReturnType<typeof fixture>>) => {
      await rm(f.sourcePath);
      await link(f.targetPath, f.sourcePath);
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const f = await fixture({ source: { kimi: providerConfig() } });
      t.after(f.cleanup);
      if (name === "sameFile") {
        // Match the two byte digests before aliasing the files in the lock callback.
        await writeFile(f.targetPath, (await f.readSource())!);
      }
      const preview = await f.subject.preview();
      const before = await f.readTarget();
      let editedTarget: string | undefined;
      let editedHome: string | undefined;
      f.beforeEdit(async () => {
        await change(f);
        editedTarget = await f.readTarget();
        editedHome = await readFile(f.homePatchPath, "utf8").catch(() => undefined);
      });
      await assert.rejects(f.subject.apply({
        profile: "paseo", revision: preview.revision, selection: [{ id: "kimi", models: ["kimi-k2"] }],
      }), /model-import-stale:/);
      assert.equal(f.writes, 0);
      assert.equal(await f.readTarget(), editedTarget ?? before);
      assert.equal(await readFile(f.homePatchPath, "utf8").catch(() => undefined), editedHome);
    });
  }
});

test("invalid selections are rejected without writing", async (t) => {
  const f = await fixture({ source: { kimi: providerConfig(), other: providerConfig({ apiKeyEnv: "OTHER_KEY" }) } });
  t.after(f.cleanup);
  const preview = await f.subject.preview();
  for (const selection of [
    [],
    [{ id: "unknown", models: ["x"] }],
    [{ id: "kimi" }],
    [{ id: "kimi", models: [] }],
    [{ id: "kimi", models: ["missing"] }],
    [{ id: "kimi", models: ["kimi-k2", "kimi-k2"] }],
    [{ id: "kimi", models: ["kimi-k2"] }, { id: "kimi", models: ["kimi-vision"] }],
  ]) {
    await assert.rejects(
      f.subject.apply({ profile: "paseo", revision: preview.revision, selection }),
      /model-import-invalid:/,
    );
  }
  assert.equal(f.writes, 0);
});
