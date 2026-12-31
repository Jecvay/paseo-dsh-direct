/** Fixed error prefixes carried across the bridge and plugin RPCs without raw DSH/YAML text. */
export const MODEL_IMPORT_ERRORS = {
  stale: "model-import-stale",
  conflict: "model-import-conflict",
  invalid: "model-import-invalid",
  failed: "model-import-failed",
} as const;
export type ModelImportErrorCode = keyof typeof MODEL_IMPORT_ERRORS;

export function modelImportErrorMessage(code: ModelImportErrorCode, detail: string): string {
  return `${MODEL_IMPORT_ERRORS[code]}: ${detail}`;
}

export function modelImportErrorCode(message: string): ModelImportErrorCode | undefined {
  for (const [code, prefix] of Object.entries(MODEL_IMPORT_ERRORS) as Array<[ModelImportErrorCode, string]>) {
    if (message.includes(`${prefix}:`)) return code;
  }
  return undefined;
}
