import assert from "node:assert/strict";
import test from "node:test";
import { getProviderName, updateProviderName } from "./provider-name.js";

function fixture(initial: Record<string, unknown> = {}) {
  let entry = initial;
  const patches: unknown[] = [];
  const read = () => ({ config: { providers: { "dsh-pi": entry } } });
  const config = {
    async get() { return read(); },
    async patch(patch: { providers: Record<string, { label: string }> }) {
      patches.push(patch);
      entry = { ...entry, ...patch.providers["dsh-pi"] };
      return read();
    },
  };
  return { config, patches };
}

test("changing author visibility patches only the registered provider's label", async () => {
  const { config, patches } = fixture({ enabled: false, command: ["dsh"] });
  assert.deepEqual(await getProviderName(config), { enabled: false, custom: false });
  await updateProviderName(config, false);
  assert.deepEqual(await updateProviderName(config, true), { enabled: true, custom: false });
  await updateProviderName(config, true);
  assert.deepEqual(await updateProviderName(config, false), { enabled: false, custom: false });
  assert.deepEqual(patches, [
    { providers: { "dsh-pi": { label: "DeepSeek Harness (Jecvay)" } } },
    { providers: { "dsh-pi": { label: "DeepSeek Harness" } } },
  ]);
});

test("a custom label or derived provider stays under the host's control", async () => {
  for (const entry of [{ label: "My DSH" }, { extends: "acp", label: "DeepSeek Harness (Jecvay)" }]) {
    const { config, patches } = fixture(entry);
    assert.deepEqual(await updateProviderName(config, true), { enabled: false, custom: true });
    assert.deepEqual(patches, []);
  }
});

test("provider name RPC failures omit raw configuration errors", async () => {
  const fail = async () => { throw new Error("raw host error"); };
  const { config } = fixture();
  await assert.rejects(getProviderName({ ...config, get: fail }), { message: "Paseo could not read the provider name." });
  await assert.rejects(updateProviderName({ ...config, patch: fail }, true), { message: "Paseo could not save the provider name." });
});
