import assert from "node:assert/strict";
import test from "node:test";
import { modelImportErrorMessage } from "../shared/model-import-errors.js";
import type { ModelImportPreview } from "../shared/model-import.js";
import {
  buildImportSelection,
  importErrorKind,
  toggleModel,
  toggleProvider,
  type ImportSelectionState,
} from "../client/import-model.js";

const preview: ModelImportPreview = {
  supported: true,
  profile: "paseo",
  sourceAvailable: true,
  revision: "rev",
  providers: [
    {
      id: "fresh", name: "Fresh", hasCatalogModels: false, credential: { status: "configured" },
      status: "new",
      models: [
        { id: "a", name: "A", status: "new" },
        { id: "b", name: "B", status: "new" },
      ],
      extraFields: [],
    },
    {
      id: "update", name: "Update", hasCatalogModels: false, credential: { status: "configured" },
      status: "update",
      models: [
        { id: "a", name: "A", status: "same" },
        { id: "b", name: "B", status: "new" },
      ],
      extraFields: [],
    },
    {
      id: "conflict", name: "Conflict", hasCatalogModels: false, credential: { status: "configured" },
      status: "conflict", conflict: "model",
      models: [
        { id: "a", name: "A", status: "conflict" },
        { id: "b", name: "B", status: "new" },
        { id: "c", name: "C", status: "conflict" },
      ],
      extraFields: [],
    },
    {
      id: "catalog", name: "Catalog", hasCatalogModels: true, credential: { status: "none" },
      status: "new", models: [], extraFields: [],
    },
    {
      id: "imported", name: "Imported", hasCatalogModels: false, credential: { status: "none" },
      status: "imported", models: [{ id: "x", name: "X", status: "same" }], extraFields: [],
    },
    {
      id: "broken", name: "Broken", hasCatalogModels: false, credential: { status: "none" },
      status: "unsupported", reason: "Provider settings differ",
      models: [{ id: "x", name: "X", status: "new" }], extraFields: [],
    },
  ],
};

test("only explicitly chosen new models are added, in source order", () => {
  const [fresh, update] = preview.providers;
  let state: ImportSelectionState = new Map();
  assert.deepEqual(buildImportSelection(preview, state), []);
  assert.equal(toggleProvider(fresh, state, true), state);
  state = toggleModel(fresh, state, "b", true);
  assert.deepEqual(buildImportSelection(preview, state), [{ id: "fresh", models: ["b"] }]);
  state = toggleModel(fresh, state, "a", true);
  assert.equal(toggleModel(update, state, "a", true), state);
  state = toggleModel(update, state, "b", true);
  assert.deepEqual(buildImportSelection(preview, state), [
    { id: "fresh", models: ["a", "b"] },
    { id: "update", models: ["b"] },
  ]);
  assert.deepEqual(buildImportSelection(preview, new Map()), []);
});

test("overwrite only accompanies explicitly selected conflicting models", () => {
  const conflict = preview.providers[2];
  let state = toggleModel(conflict, new Map(), "b", true);
  assert.deepEqual(buildImportSelection(preview, state), [{ id: "conflict", models: ["b"] }]);
  state = toggleModel(conflict, state, "a", true);
  assert.deepEqual(buildImportSelection(preview, state), [
    { id: "conflict", models: ["a", "b"], overwrite: true },
  ]);
  state = toggleModel(conflict, state, "a", false);
  assert.deepEqual(buildImportSelection(preview, state), [{ id: "conflict", models: ["b"] }]);
});

test("catalog providers select as a whole and unavailable or imported rows stay skipped", () => {
  const [, , , catalog, imported, broken] = preview.providers;
  const state = toggleProvider(catalog, new Map(), true);
  assert.deepEqual(buildImportSelection(preview, state), [{ id: "catalog" }]);
  assert.equal(toggleModel(broken, state, "x", true), state);
  assert.equal(toggleModel(imported, state, "x", true), state);
  assert.deepEqual(buildImportSelection(preview, new Map([
    [broken.id, ["x"]],
    [imported.id, ["x"]],
  ])), []);
  assert.deepEqual(buildImportSelection(preview, toggleProvider(catalog, state, false)), []);
});

test("provider-level conflicts from older bridges cannot enter the request", () => {
  const [fresh] = preview.providers;
  const provider = { ...fresh, status: "conflict", conflict: "provider" } as const;
  const state: ImportSelectionState = new Map();
  assert.equal(toggleModel(provider, state, "a", true), state);
  assert.deepEqual(buildImportSelection({ ...preview, providers: [provider] }, new Map([
    [provider.id, ["a"]],
  ])), []);
});

test("error kinds map fixed prefixes and unknown failures fall back to failed", () => {
  assert.equal(importErrorKind(new Error(modelImportErrorMessage("stale", "x"))), "stale");
  assert.equal(importErrorKind(new Error(modelImportErrorMessage("conflict", "x"))), "conflict");
  assert.equal(importErrorKind(new Error(modelImportErrorMessage("invalid", "x"))), "invalid");
  assert.equal(importErrorKind(new Error(modelImportErrorMessage("failed", "x"))), "failed");
  assert.equal(importErrorKind(new Error("request timed out")), "failed");
});
