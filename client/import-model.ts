import { modelImportErrorCode } from "../shared/model-import-errors.js";
import type {
  ModelImportPreview,
  ModelImportProvider,
  ModelImportSelection,
} from "../shared/model-import.js";

/** Selected provider IDs map to selected model IDs, or an empty array for a catalog. */
export type ImportSelectionState = ReadonlyMap<string, readonly string[]>;

export function isProviderImportable(provider: ModelImportProvider): boolean {
  return provider.status === "new" || provider.status === "update" ||
    (provider.status === "conflict" && provider.conflict === "model" && !provider.hasCatalogModels);
}

export function toggleProvider(
  provider: ModelImportProvider,
  state: ImportSelectionState,
  selected: boolean,
): ImportSelectionState {
  if (!isProviderImportable(provider) || !provider.hasCatalogModels) return state;
  const next = new Map(state);
  if (selected) next.set(provider.id, []);
  else next.delete(provider.id);
  return next;
}

export function toggleModel(
  provider: ModelImportProvider,
  state: ImportSelectionState,
  modelId: string,
  selected: boolean,
): ImportSelectionState {
  if (!isProviderImportable(provider) || provider.hasCatalogModels) return state;
  if (!provider.models.some((model) => model.id === modelId && model.status !== "same")) return state;
  const chosen = new Set(state.get(provider.id));
  if (selected) chosen.add(modelId);
  else chosen.delete(modelId);
  const next = new Map(state);
  if (chosen.size > 0) next.set(provider.id, [...chosen]);
  else next.delete(provider.id);
  return next;
}

export function buildImportSelection(
  preview: ModelImportPreview,
  state: ImportSelectionState,
): ModelImportSelection[] {
  const selection: ModelImportSelection[] = [];
  for (const provider of preview.providers) {
    if (!isProviderImportable(provider)) continue;
    const current = state.get(provider.id);
    if (!current) continue;
    if (provider.hasCatalogModels) {
      selection.push({ id: provider.id });
      continue;
    }
    const chosen = new Set(current);
    const models = provider.models.filter((model) => model.status !== "same" && chosen.has(model.id));
    if (models.length === 0) continue;
    const overwrite = models.some((model) => model.status === "conflict");
    selection.push({
      id: provider.id,
      models: models.map((model) => model.id),
      ...(overwrite ? { overwrite: true } : {}),
    });
  }
  return selection;
}

export function importErrorKind(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return modelImportErrorCode(message) ?? "failed";
}
