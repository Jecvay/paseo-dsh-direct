import assert from "node:assert/strict";
import test from "node:test";
import type { ModelImportApplyResult, ModelImportPreview } from "../shared/model-import.js";
import type { DshBridge } from "./bridge-client.js";
import { createModelImportAccess } from "./model-import.js";
import { settingsTargetKey } from "./profile-target.js";

const preview: ModelImportPreview = {
  supported: true,
  profile: "paseo",
  sourceAvailable: true,
  providers: [{
    id: "kimi",
    name: "Kimi",
    hasCatalogModels: false,
    credential: { status: "configured" },
    status: "new",
    models: [{ id: "m", name: "M", status: "new" }],
    extraFields: [],
  }],
  revision: "native-hash",
};
const applied: ModelImportApplyResult = {
  changed: true,
  addedProviders: 1,
  updatedProviders: 0,
  addedModels: 1,
  replacedModels: 0,
};

function fixture() {
  let closed = 0;
  let opened = 0;
  let closeFails = false;
  let failRequest = false;
  let profile = "paseo";
  let onOpen: (() => void) | undefined;
  const requests: Array<{ method: string; params: unknown }> = [];
  const access = createModelImportAccess({
    target: async () => ({ configured: { profile } }),
    open: async () => {
      opened++;
      onOpen?.();
      return {
        request: async (method: string, params: unknown) => {
          requests.push({ method, params });
          if (failRequest) throw new Error("bridge request failed");
          if (method === "model-import.preview") return preview;
          if (method === "model-import.apply") return applied;
          throw new Error(`unexpected method ${method}`);
        },
        close: async () => {
          closed++;
          if (closeFails) throw new Error("close failed");
        },
      } as unknown as DshBridge;
    },
  });
  return {
    access,
    requests,
    get opened() { return opened; },
    get closed() { return closed; },
    set profile(value: string) { profile = value; },
    onOpen(callback: () => void) { onOpen = callback; },
    failClose() { closeFails = true; },
    failRequest() { failRequest = true; },
  };
}

test("preview prefixes the bridge hash with the target key and closes its bridge", async () => {
  const f = fixture();
  const view = await f.access.preview();
  assert.equal(view.supported, true);
  assert.notEqual(view.revision, preview.revision);
  assert.ok(view.revision.endsWith(`:${preview.revision}`));
  assert.deepEqual(f.requests[0], { method: "model-import.preview", params: {} });
  assert.equal(f.closed, 1);
  await f.access.dispose();
  await assert.rejects(f.access.preview(), /shutting down/);
});

test("apply strips the target key and sends only the native revision and selection", async () => {
  const f = fixture();
  const view = await f.access.preview();
  const result = await f.access.apply({
    profile: "paseo",
    revision: view.revision,
    selection: [{ id: "kimi", models: ["m"] }],
  });
  assert.deepEqual(result, applied);
  assert.deepEqual(f.requests[1], {
    method: "model-import.apply",
    params: { profile: "paseo", revision: "native-hash", selection: [{ id: "kimi", models: ["m"] }] },
  });
  assert.equal(f.closed, 2);
});

test("stale launch settings or another profile are rejected before opening a bridge", async () => {
  const f = fixture();
  const view = await f.access.preview();
  f.profile = "other";
  await assert.rejects(
    f.access.apply({ profile: "paseo", revision: view.revision, selection: [] }),
    /model-import-stale:/,
  );
  assert.equal(f.opened, 1);
  await assert.rejects(
    f.access.apply({ profile: "other", revision: "other:hash", selection: [] }),
    /model-import-stale:/,
  );
  assert.equal(f.opened, 1);
  f.profile = "paseo";
  await assert.rejects(
    f.access.apply({ profile: "paseo", revision: "no-prefix", selection: [] }),
    /model-import-stale:/,
  );
  assert.equal(f.opened, 1);
});

test("close failures do not hide a successful preview or apply", async (t) => {
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => diagnostics.push(args));
  const f = fixture();
  f.failClose();
  const view = await f.access.preview();
  assert.equal(view.supported, true);
  const result = await f.access.apply({
    profile: "paseo",
    revision: view.revision,
    selection: [{ id: "kimi", models: ["m"] }],
  });
  assert.deepEqual(result, applied);
  assert.equal(f.closed, 2);
  assert.ok(diagnostics.length >= 2);
});

test("a profile change during bridge launch prevents the write", async () => {
  const f = fixture();
  const view = await f.access.preview();
  f.onOpen(() => { f.profile = "other"; });
  await assert.rejects(f.access.apply({
    profile: view.profile,
    revision: view.revision,
    selection: [{ id: "kimi", models: ["m"] }],
  }), /model-import-stale:/);
  assert.deepEqual(f.requests.map(({ method }) => method), ["model-import.preview"]);
  assert.equal(f.closed, 2);
});

test("failed bridge requests still release the bridge", async () => {
  const f = fixture();
  f.failRequest();
  await assert.rejects(f.access.preview(), /model-import-failed:/);
  assert.equal(f.closed, 1);
});

test("target identity covers executable, launch arguments, profile and DSH home", () => {
  const base = { configured: {}, launch: { command: "dsh", args: [], env: { DSH_HOME: "/one" } } };
  const original = settingsTargetKey(base);
  assert.notEqual(original, settingsTargetKey({ ...base, configured: { executable: "/other/dsh" } }));
  assert.notEqual(original, settingsTargetKey({ ...base, configured: { profile: "other" } }));
  assert.notEqual(original, settingsTargetKey({ ...base, launch: { ...base.launch, args: ["--option"] } }));
  assert.notEqual(original, settingsTargetKey({ ...base, launch: { ...base.launch, env: { DSH_HOME: "/two" } } }));
});
