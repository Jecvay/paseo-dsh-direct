import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export {
  MODEL_IMPORT_ERRORS,
  modelImportErrorMessage,
  modelImportErrorCode,
  type ModelImportErrorCode,
} from "./model-import-errors.js";

export const modelImportCredentialSchema = z.object({
  status: z.enum(["configured", "missing", "stored-login", "none", "unknown"]),
});
export type ModelImportCredential = z.infer<typeof modelImportCredentialSchema>;

export const modelImportModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(["new", "same", "conflict"]),
});
export type ModelImportModel = z.infer<typeof modelImportModelSchema>;

export const modelImportProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  api: z.string().optional(),
  /** Endpoint with userinfo, query and fragment removed. */
  endpoint: z.string().optional(),
  /** True when the source provider uses DSH's installed model catalog rather than an explicit model list. */
  hasCatalogModels: z.boolean(),
  credential: modelImportCredentialSchema,
  status: z.enum(["new", "update", "conflict", "imported", "unsupported"]),
  conflict: z.enum(["provider", "model"]).optional(),
  reason: z.string().optional(),
  models: z.array(modelImportModelSchema),
  /** Provider fields copied along with the selected models, names only. */
  extraFields: z.array(z.string()),
});
export type ModelImportProvider = z.infer<typeof modelImportProviderSchema>;

export const modelImportPreviewSchema = z.object({
  supported: z.boolean(),
  reason: z.string().optional(),
  profile: z.string(),
  sourceAvailable: z.boolean(),
  sourceReason: z.string().optional(),
  providers: z.array(modelImportProviderSchema),
  revision: z.string(),
});
export type ModelImportPreview = z.infer<typeof modelImportPreviewSchema>;

export const modelImportSelectionSchema = z.object({
  id: z.string().min(1),
  /** Explicit model ids in source order; omitted for a catalog provider. */
  models: z.array(z.string().min(1)).optional(),
  overwrite: z.boolean().optional(),
});
export type ModelImportSelection = z.infer<typeof modelImportSelectionSchema>;

export const modelImportApplyInputSchema = z.object({
  profile: z.string().min(1),
  revision: z.string().min(1),
  selection: z.array(modelImportSelectionSchema),
});
export type ModelImportApplyInput = z.infer<typeof modelImportApplyInputSchema>;

export const modelImportApplyResultSchema = z.object({
  changed: z.boolean(),
  addedProviders: z.number().int().nonnegative(),
  updatedProviders: z.number().int().nonnegative(),
  addedModels: z.number().int().nonnegative(),
  replacedModels: z.number().int().nonnegative(),
});
export type ModelImportApplyResult = z.infer<typeof modelImportApplyResultSchema>;

export const modelImportRefreshResultSchema = z.object({
  refreshed: z.boolean(),
});
export type ModelImportRefreshResult = z.infer<typeof modelImportRefreshResultSchema>;

export const previewModelImport = defineRpc({
  name: "model-import.preview",
  input: z.object({}),
  output: modelImportPreviewSchema,
});
export const applyModelImport = defineRpc({
  name: "model-import.apply",
  input: modelImportApplyInputSchema,
  output: modelImportApplyResultSchema,
});
export const refreshModelImport = defineRpc({
  name: "model-import.refresh",
  input: z.object({}),
  output: modelImportRefreshResultSchema,
});
