import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  ModelImportApplyResult,
  ModelImportCredential,
  ModelImportModel,
  ModelImportPreview,
  ModelImportProvider,
  ModelImportSelection,
} from "../../shared/model-import.js";
import { modelImportErrorMessage } from "../../shared/model-import-errors.js";
import type {
  HostConfigEntry,
  HostContext,
  HostServices,
} from "./host.js";

const NAMESPACE = "llm-pi-ai";
const PROVIDER_ROW_NAME = "@deepseek-ai/dsh-llm-pi-ai/provider";
const ADAPTER_ROW_NAME = "@deepseek-ai/dsh-llm-pi-ai";
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RECORD_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const SECRET_KEY_PATTERN =
  /^(?:api[_-]?key|apikey|secret|token|password|authorization|authToken|accessToken|clientSecret|cookie)$/i;
const PROVIDER_CONFLICT = "The active profile already has this provider with different settings. Edit it directly to change its configuration.";
const STALE_PREVIEW = modelImportErrorMessage(
  "stale", "The source or target configuration changed; reload the preview and review again.",
);

type ParseEntryYaml = (text: string) => unknown;

export interface ModelImportOptions {
  parseEntryYaml?: ParseEntryYaml;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function record(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error("Expected an object");
  return value;
}

/** Object insertion order must not invalidate tokens; array order is meaningful. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isPlainObject(value))
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}

function withoutModels(config: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...config };
  delete copy.models;
  return copy;
}

function endpointOrigin(value: unknown): string | undefined {
  // URL normalizes empty userinfo and empty query/fragment markers away.
  if (typeof value !== "string" || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(value) || /[?#\s\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    const segments = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    if (segments.some((segment, index) =>
      /^(?:sk-(?:[\w-]{12,})|gh[pousr]_[\w]{16,}|eyJ[\w.-]{24,})$/i.test(segment) ||
      (index < segments.length - 1 && /^(?:api[-_]?key|access[-_]?token|secret|password)$/i.test(segment)))) {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

function configIssue(value: unknown, source: boolean, ancestors = new Set<object>()): string | undefined {
  if (!Array.isArray(value) && !isPlainObject(value)) return undefined;
  if (ancestors.has(value)) return "Model configuration contains a circular YAML alias.";
  ancestors.add(value);
  if (!Array.isArray(value) && typeof value.__jsExpr === "string") {
    return "Model configuration uses a dynamic expression. Edit the profile directly.";
  }
  for (const [key, child] of Object.entries(value)) {
    if (source && child !== undefined) {
      if (SECRET_KEY_PATTERN.test(key) && child !== null && child !== "") {
        return "Provider configuration contains a literal credential. Use a credential reference in DSH Desktop.";
      }
      if (key === "headers" && (!isPlainObject(child) || Object.keys(child).length > 0)) {
        return "Provider configuration contains custom headers. Configure the provider directly.";
      }
      if (key === "baseURL" && !endpointOrigin(child)) {
        return "The provider endpoint must use HTTP or HTTPS without user information, a query, or a fragment.";
      }
    }
    const issue = configIssue(child, source, ancestors);
    if (issue) return issue;
  }
  ancestors.delete(value);
  return undefined;
}

interface RawProvider {
  id: string;
  config: unknown;
  reason?: string;
}

function parsePatch(parseEntryYaml: ParseEntryYaml, file: TextFile): Record<string, unknown>[] {
  if (file.problem) throw new Error("Unreadable patch");
  if (!file.exists) return [];
  const parsed = parseEntryYaml(file.text ?? "");
  if (!Array.isArray(parsed) || !parsed.every(isPlainObject)) throw new Error("Invalid patch list");
  return parsed;
}

function adapterOverride(item: Record<string, unknown>): boolean {
  return item.id === NAMESPACE && item.insert === undefined && (!item.name || item.name === ADAPTER_ROW_NAME);
}

function providerRoute(config: unknown): string | undefined {
  return isPlainObject(config) && typeof config.provider === "string" && config.provider.trim()
    ? config.provider
    : undefined;
}

function collectPatchRows(patches: Record<string, unknown>[]) {
  let insertedAdapter = false;
  const rows: Array<{ options: Record<string, unknown>; nested: boolean }> = [];
  const byId = new Map<string, Record<string, unknown>>();
  const visited = new Set<unknown>();
  const visit = (list: unknown[], nested: boolean): void => {
    if (visited.has(list)) throw new Error("Ambiguous patch rows");
    visited.add(list);
    for (const row of list) {
      if (!isPlainObject(row)) throw new Error("Invalid inserted row");
      if (row.id === NAMESPACE || row.name === ADAPTER_ROW_NAME) insertedAdapter = true;
      if (row.name === PROVIDER_ROW_NAME) {
        const options = { ...row };
        rows.push({ options, nested });
        if (typeof row.id === "string") {
          if (byId.has(row.id)) throw new Error("Ambiguous provider row ID");
          byId.set(row.id, options);
        }
      }
      if (row.group && Array.isArray(row.config)) visit(row.config, true);
    }
    visited.delete(list);
  };
  for (const item of patches) {
    if (Array.isArray(item.insert)) {
      visit(item.insert, Boolean(item.id));
      continue;
    }
    if (Array.isArray(item.config)) visit(item.config, true);
    const row = typeof item.id === "string" ? byId.get(item.id) : undefined;
    if (!row || (item.name && item.name !== row.name)) continue;
    if (Object.hasOwn(item, "config")) row.config = item.config;
    if (Object.hasOwn(item, "disabled")) row.disabled = item.disabled;
  }
  return { insertedAdapter, rows };
}

function collectSourceProviders(patches: Record<string, unknown>[]): RawProvider[] {
  const { insertedAdapter, rows } = collectPatchRows(patches);
  if (insertedAdapter) throw new Error("Ambiguous model adapter declaration");

  let config: unknown;
  let disabled: unknown;
  for (const item of patches) {
    if (!adapterOverride(item)) continue;
    if (Object.hasOwn(item, "config")) config = item.config;
    if (Object.hasOwn(item, "disabled")) disabled = item.disabled;
  }
  if (disabled === true) return [];
  if (disabled !== undefined && disabled !== null && disabled !== false) {
    throw new Error("The source model adapter uses a dynamic activation setting");
  }
  const providers = new Map<string, RawProvider>();
  if (config !== undefined && config !== null) {
    const selected = record(config).providers;
    if (selected !== undefined) {
      for (const [id, profile] of Object.entries(record(selected))) {
        if (!id.trim()) throw new Error("Invalid provider id");
        providers.set(id, { id, config: profile });
      }
    }
  }
  // Top-level inserts follow the bundled adapter in the composed list even if
  // their patch appears before its config override. Group placement is unknown.
  const ambiguousRoutes = new Map<string, string>();
  for (const { options, nested } of rows) {
    if (options.disabled === true) continue;
    const id = providerRoute(options.config);
    if (!id || !isPlainObject(options.config)) throw new Error("Unknown route in the Desktop profile");
    if (nested || (options.disabled !== undefined && options.disabled !== null && options.disabled !== false)) {
      ambiguousRoutes.set(id, "The Desktop provider row depends on dynamic or nested configuration. Configure it directly.");
    }
    const profile = { ...options.config };
    delete profile.provider;
    providers.set(id, { id, config: profile });
  }
  for (const [id, reason] of ambiguousRoutes) {
    providers.set(id, { id, config: undefined, reason });
  }
  return [...providers.values()];
}

interface TextFile {
  exists: boolean;
  hash: string;
  text?: string;
  problem?: "encoding" | "unreadable";
}

function readTextFile(file: string): TextFile {
  let bytes: Buffer;
  try {
    const info = statSync(file);
    if (!info.isFile()) return { exists: false, hash: "unreadable", problem: "unreadable" };
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, hash: "missing" };
    }
    return { exists: false, hash: "unreadable", problem: "unreadable" };
  }
  const hash = createHash("sha256").update(bytes).digest("hex");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { exists: true, hash, text };
  } catch {
    return { exists: true, hash, problem: "encoding" };
  }
}

function sameFile(sourcePath: string, targetPath: string): boolean {
  if (path.resolve(sourcePath) === path.resolve(targetPath)) return true;
  const source = statSync(sourcePath, { throwIfNoEntry: false });
  const target = statSync(targetPath, { throwIfNoEntry: false });
  if (source && target) return source.dev === target.dev && source.ino === target.ino;
  if (!source) return false;
  const parent = realpathSync(path.dirname(targetPath));
  return path.join(parent, path.basename(targetPath)) === realpathSync(sourcePath);
}

interface PatchSnapshot {
  sourcePath: string;
  targetPath: string;
  homePath: string;
  sourceHash: string;
  targetHash: string;
  homeHash: string;
}

function patchesMatch(snapshot: PatchSnapshot): boolean {
  try {
    return !lstatSync(snapshot.targetPath, { throwIfNoEntry: false })?.isSymbolicLink() &&
      readTextFile(snapshot.sourcePath).hash === snapshot.sourceHash &&
      readTextFile(snapshot.targetPath).hash === snapshot.targetHash &&
      readTextFile(snapshot.homePath).hash === snapshot.homeHash &&
      !sameFile(snapshot.sourcePath, snapshot.targetPath) &&
      !sameFile(snapshot.homePath, snapshot.targetPath);
  } catch {
    return false;
  }
}

interface SourceModel {
  id: string;
  name: string;
  config: Record<string, unknown>;
}

interface ValidSource {
  id: string;
  name: string;
  config: Record<string, unknown>;
  catalog: boolean;
  models: SourceModel[];
  api?: string;
  endpoint?: string;
  extraFields: string[];
}

interface SourceEntry {
  id: string;
  valid?: ValidSource;
  reason?: string;
}

interface ImportContext {
  editor: NonNullable<HostServices["configEditor"]>;
  entry: HostConfigEntry;
  llm: HostServices["llm"];
  patches: PatchSnapshot;
  occupiedRoutes: Set<string>;
  raw: Record<string, unknown>;
  rawProviders: Record<string, unknown>;
  providers: SourceEntry[];
  sourceAvailable: boolean;
  sourceReason?: string;
  revision: string;
}

interface ProviderRelation {
  status: ModelImportProvider["status"];
  conflict?: "provider" | "model";
  models: ModelImportModel[];
}

function targetModelsOf(target: Record<string, unknown>): Map<string, Record<string, unknown>> | undefined {
  const raw = target.models;
  if (!Array.isArray(raw)) return undefined;
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of raw) {
    if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim() || byId.has(entry.id)) {
      return undefined;
    }
    byId.set(entry.id, entry);
  }
  return byId;
}

function validateSourceProvider({ id, config, reason }: RawProvider, shadowRoutes: Set<string>): SourceEntry {
  if (shadowRoutes.has(id)) {
    return {
      id,
      reason: "The active profile already uses this provider route in another adapter or provider row. Edit it directly.",
    };
  }
  if (reason) return { id, reason };
  if (!isPlainObject(config)) return { id, reason: "Provider configuration is not a plain mapping." };
  const issue = configIssue(config, true);
  if (issue) return { id, reason: issue };
  if (config.apiKeyEnv !== undefined && (typeof config.apiKeyEnv !== "string" || !REF_PATTERN.test(config.apiKeyEnv))) {
    return { id, reason: "Provider credential reference is invalid; fix it in DSH Desktop first." };
  }
  if (config.displayName !== undefined && (typeof config.displayName !== "string" || config.displayName.trim().length === 0)) {
    return { id, reason: "Provider display name is invalid." };
  }
  if (config.api !== undefined && (typeof config.api !== "string" || config.api.trim().length === 0)) {
    return { id, reason: "Provider protocol is invalid." };
  }
  let catalog = true;
  const models: SourceModel[] = [];
  if (config.models !== undefined) {
    if (!Array.isArray(config.models)) return { id, reason: "Provider model list is invalid." };
    if (config.models.length > 0) {
      catalog = false;
      const seen = new Set<string>();
      for (const entry of config.models) {
        if (!isPlainObject(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
          return { id, reason: "Provider model list is invalid." };
        }
        if (entry.name !== undefined && typeof entry.name !== "string") {
          return { id, reason: "Provider model list is invalid." };
        }
        if (seen.has(entry.id)) return { id, reason: "Provider model list is invalid." };
        seen.add(entry.id);
        models.push({
          id: entry.id,
          name: typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name : entry.id,
          config: entry,
        });
      }
    }
  }
  const api = typeof config.api === "string" ? config.api : undefined;
  const endpoint = endpointOrigin(config.baseURL);
  const extraFields = Object.keys(config)
    .filter((key) => !["apiKeyEnv", "displayName", "api", "baseURL", "models"].includes(key))
    .sort();
  return {
    id,
    valid: {
      id,
      name: typeof config.displayName === "string" && config.displayName.trim().length > 0 ? config.displayName : id,
      config,
      catalog,
      models,
      ...(api ? { api } : {}),
      ...(endpoint ? { endpoint } : {}),
      extraFields,
    },
  };
}

function relationOf(source: ValidSource, target: unknown): ProviderRelation {
  if (target === undefined) {
    return {
      status: "new",
      models: source.models.map((model) => ({ id: model.id, name: model.name, status: "new" })),
    };
  }
  const providerConflict: ProviderRelation = { status: "unsupported", conflict: "provider", models: [] };
  if (!isPlainObject(target) || !isDeepStrictEqual(canonical(withoutModels(source.config)), canonical(withoutModels(target)))) {
    return providerConflict;
  }
  const targetModels = targetModelsOf(target);
  if (source.catalog) {
    return target.models === undefined || targetModels?.size === 0
      ? { status: "imported", models: [] }
      : providerConflict;
  }
  if (!targetModels?.size) return providerConflict;
  const statuses = source.models.map((model): ModelImportModel => {
    const existing = targetModels.get(model.id);
    return {
      id: model.id,
      name: model.name,
      status: existing === undefined ? "new" : isDeepStrictEqual(existing, model.config) ? "same" : "conflict",
    };
  });
  if (statuses.some((model) => model.status === "conflict")) {
    return { status: "conflict", conflict: "model", models: statuses };
  }
  if (statuses.some((model) => model.status === "new")) return { status: "update", models: statuses };
  return { status: "imported", models: statuses };
}

function parseSelection(value: unknown): ModelImportSelection[] {
  if (!Array.isArray(value)) {
    throw new Error(modelImportErrorMessage("invalid", "The import selection is invalid."));
  }
  const seen = new Set<string>();
  return value.map((raw) => {
    if (!isPlainObject(raw) || typeof raw.id !== "string" || raw.id.trim().length === 0) {
      throw new Error(modelImportErrorMessage("invalid", "The import selection is invalid."));
    }
    if (seen.has(raw.id)) {
      throw new Error(modelImportErrorMessage("invalid", "A provider may only be selected once."));
    }
    seen.add(raw.id);
    if (raw.models !== undefined) {
      if (!Array.isArray(raw.models) || raw.models.some((model) => typeof model !== "string" || model.trim().length === 0)) {
        throw new Error(modelImportErrorMessage("invalid", "The import selection is invalid."));
      }
    }
    if (raw.overwrite !== undefined && typeof raw.overwrite !== "boolean") {
      throw new Error(modelImportErrorMessage("invalid", "The import selection is invalid."));
    }
    return {
      id: raw.id,
      ...(raw.models !== undefined ? { models: raw.models as string[] } : {}),
      ...(raw.overwrite === true ? { overwrite: true } : {}),
    };
  });
}

function occupiedRoutes(llm: HostServices["llm"], rawProviders: Record<string, unknown>): Set<string> {
  const otherRoutes = new Set<string>();
  const ownRoutes = new Set<string>();
  for (const { provider, settingsNs, settingsPath } of llm.listConfigurableProviders?.() ?? []) {
    if (settingsNs === NAMESPACE && isDeepStrictEqual(settingsPath, ["providers", provider])) ownRoutes.add(provider);
    else otherRoutes.add(provider);
  }
  for (const { id } of llm.listProviders()) {
    if (!Object.hasOwn(rawProviders, id) || !ownRoutes.has(id)) otherRoutes.add(id);
  }
  return otherRoutes;
}

/** Native DSH profile import logic. */
export class ModelImport {
  constructor(
    private readonly ctx: HostContext,
    private readonly profile: string,
    private readonly options: ModelImportOptions = {},
  ) {}

  private readContext():
    | { ok: true; ctx: ImportContext }
    | { ok: false; reason: string } {
    let editor: HostServices["configEditor"];
    let profile: HostServices["profileContext"];
    let llm: HostServices["llm"];
    try {
      editor = this.ctx.get("configEditor");
      profile = this.ctx.get("profileContext");
      llm = this.ctx.get("llm");
    } catch {
      return { ok: false, reason: "This DSH profile does not provide writable model provider settings." };
    }
    if (
      typeof editor?.edit !== "function" || typeof editor.configuration !== "function" ||
      typeof profile?.home !== "string" || typeof profile.patchPath !== "string" ||
      typeof llm?.listProviders !== "function"
    ) {
      return { ok: false, reason: "This DSH profile does not provide writable model provider settings." };
    }
    const parseEntryYaml = this.options.parseEntryYaml;
    if (!parseEntryYaml) {
      return {
        ok: false,
        reason: "This DSH version does not expose its configuration parser for DSH Desktop imports.",
      };
    }
    const sourcePath = path.join(profile.home, "profiles", "desktop", "cordis.patch.yml");
    const homePath = path.join(profile.home, "cordis.patch.yml");
    const targetPath = profile.patchPath;

    const targetFile = readTextFile(targetPath);
    let targetInfo: ReturnType<typeof collectPatchRows>;
    try {
      targetInfo = collectPatchRows(parsePatch(parseEntryYaml, targetFile));
    } catch {
      return { ok: false, reason: "The active profile configuration could not be read safely." };
    }
    if (targetInfo.insertedAdapter) {
      return {
        ok: false,
        reason: "The active profile defines its own llm-pi-ai plugin row; edit it directly instead.",
      };
    }

    const homeFile = readTextFile(homePath);
    let homeInfo: ReturnType<typeof collectPatchRows>;
    try {
      const patches = parsePatch(parseEntryYaml, homeFile);
      homeInfo = collectPatchRows(patches);
      if (
        homeInfo.insertedAdapter ||
        patches.some((item) => adapterOverride(item) && Object.hasOwn(item, "config")) ||
        sameFile(homePath, targetPath)
      ) {
        return {
          ok: false,
          reason: "The shared DSH home patch overrides the llm-pi-ai configuration or points to the active profile. Edit it directly.",
        };
      }
    } catch {
      return { ok: false, reason: "The shared DSH home configuration could not be read safely." };
    }

    const sourceFile = readTextFile(sourcePath);
    try {
      if (sameFile(sourcePath, targetPath)) {
        return {
          ok: false,
          reason: "The DSH Desktop profile points to the active profile configuration; import is unavailable.",
        };
      }
      if (lstatSync(targetPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return { ok: false, reason: "The active profile configuration is a symbolic link. Edit its target directly." };
      }
    } catch {
      return { ok: false, reason: "The Desktop and active profile configuration paths could not be checked safely." };
    }
    let sourceAvailable = false;
    let sourceReason: string | undefined;
    let rawProviders: RawProvider[] = [];
    if (!sourceFile.exists) {
      sourceReason =
        sourceFile.problem === "unreadable"
          ? "The DSH Desktop profile configuration could not be read."
          : "No DSH Desktop profile configuration was found in this DSH home.";
    } else if (sourceFile.problem === "encoding") {
      sourceReason = "The DSH Desktop profile configuration is not valid UTF-8.";
    } else {
      try {
        rawProviders = collectSourceProviders(parsePatch(parseEntryYaml, sourceFile));
        sourceAvailable = true;
      } catch {
        sourceReason = "The DSH Desktop profile configuration could not be read safely.";
      }
    }

    let rows: ReturnType<NonNullable<HostServices["configEditor"]>["configuration"]>;
    try {
      rows = editor.configuration();
    } catch {
      return { ok: false, reason: "The active profile configuration could not be read." };
    }
    const adapters = rows.filter(({ entry }) => entry.options.id === NAMESPACE || entry.options.name === ADAPTER_ROW_NAME);
    const adapter = adapters[0];
    if (adapters.length !== 1 || !adapter || adapter.inserted || adapter.entry.options.disabled ||
        adapter.entry.options.id !== NAMESPACE || adapter.entry.options.name !== ADAPTER_ROW_NAME) {
      return { ok: false, reason: "This DSH profile does not provide writable model provider settings." };
    }
    const { entry } = adapter;
    const raw = structuredClone(entry.options.config ?? {});
    if (!isPlainObject(raw)) {
      return { ok: false, reason: "The active profile's model configuration could not be read safely." };
    }
    const issue = configIssue(raw, false);
    if (issue) return { ok: false, reason: issue };
    const targetProviders = raw.providers === undefined ? {} : raw.providers;
    if (!isPlainObject(targetProviders)) {
      return { ok: false, reason: "The active profile's model configuration could not be read safely." };
    }

    let occupied: Set<string>;
    try {
      occupied = occupiedRoutes(llm, targetProviders);
    } catch {
      return { ok: false, reason: "The active DSH model routes could not be read safely." };
    }
    const shadowRoutes = new Set(occupied);
    for (const { options } of [...targetInfo.rows, ...homeInfo.rows, ...rows.map(({ entry }) => ({ options: entry.options }))]) {
      if (options.name !== PROVIDER_ROW_NAME || options.disabled === true) continue;
      const route = providerRoute(options.config);
      if (!route) return { ok: false, reason: "The active profile has a provider row with an unknown route." };
      shadowRoutes.add(route);
    }

    const providers = rawProviders.map((provider) =>
      validateSourceProvider(provider, shadowRoutes),
    );
    const patches = {
      sourcePath, targetPath, homePath,
      sourceHash: sourceFile.hash, targetHash: targetFile.hash, homeHash: homeFile.hash,
    };
    const revision = createHash("sha256")
      .update(JSON.stringify(canonical({ profile: this.profile, patches, raw, shadowRoutes: [...shadowRoutes].sort() })))
      .digest("hex");
    return {
      ok: true,
      ctx: {
        editor,
        entry,
        llm,
        patches,
        occupiedRoutes: occupied,
        raw,
        rawProviders: targetProviders,
        providers,
        sourceAvailable,
        ...(sourceReason ? { sourceReason } : {}),
        revision,
      },
    };
  }

  private async credentialFor(source: ValidSource): Promise<ModelImportCredential> {
    try {
      const credentials = this.ctx.get("credentials");
      if (typeof source.config.apiKeyEnv === "string") {
        const configured = (await credentials?.describe?.(source.config.apiKeyEnv))?.configured;
        return { status: configured === true ? "configured" : configured === false ? "missing" : "unknown" };
      }
      if (RECORD_ID_PATTERN.test(source.id)) {
        const configured = (await credentials?.describeRecord?.(`${NAMESPACE}/${source.id}`))?.configured;
        return { status: configured === true ? "stored-login" : configured === false ? "none" : "unknown" };
      }
      return { status: "none" };
    } catch {
      return { status: "unknown" };
    }
  }

  private async buildProviderPreviews(ctx: ImportContext): Promise<ModelImportProvider[]> {
    const previews: ModelImportProvider[] = [];
    for (const entry of ctx.providers) {
      if (!entry.valid) {
        previews.push({
          id: entry.id,
          name: entry.id,
          hasCatalogModels: false,
          credential: { status: "none" },
          status: "unsupported",
          reason: entry.reason ?? "This provider cannot be imported.",
          models: [],
          extraFields: [],
        });
        continue;
      }
      const source = entry.valid;
      const relation = relationOf(
        source,
        Object.hasOwn(ctx.rawProviders, entry.id) ? ctx.rawProviders[entry.id] : undefined,
      );
      previews.push({
        id: entry.id,
        name: source.name,
        ...(source.api ? { api: source.api } : {}),
        ...(source.endpoint ? { endpoint: source.endpoint } : {}),
        hasCatalogModels: source.catalog,
        credential: relation.conflict === "provider" ? { status: "none" } : await this.credentialFor(source),
        status: relation.status,
        ...(relation.conflict ? { conflict: relation.conflict } : {}),
        ...(relation.conflict === "provider" ? { reason: PROVIDER_CONFLICT } : {}),
        models: relation.models,
        extraFields: source.extraFields,
      });
    }
    return previews;
  }

  async preview(): Promise<ModelImportPreview> {
    const result = this.readContext();
    if (!result.ok) {
      return {
        supported: false,
        reason: result.reason,
        profile: this.profile,
        sourceAvailable: false,
        providers: [],
        revision: "",
      };
    }
    const ctx = result.ctx;
    return {
      supported: true,
      profile: this.profile,
      sourceAvailable: ctx.sourceAvailable,
      ...(ctx.sourceReason ? { sourceReason: ctx.sourceReason } : {}),
      providers: await this.buildProviderPreviews(ctx),
      revision: ctx.revision,
    };
  }

  async apply(input: unknown): Promise<ModelImportApplyResult> {
    const request = record(input);
    if (request.profile !== this.profile) {
      throw new Error(
        modelImportErrorMessage("stale", "This preview belongs to another DSH profile; reload the preview and try again."),
      );
    }
    if (typeof request.revision !== "string" || request.revision.length === 0) {
      throw new Error(modelImportErrorMessage("invalid", "The import preview is missing a revision."));
    }
    const selection = parseSelection(request.selection);
    if (selection.length === 0) {
      throw new Error(modelImportErrorMessage("invalid", "Select at least one provider or model to import."));
    }
    const result = this.readContext();
    if (!result.ok || request.revision !== result.ctx.revision) throw new Error(STALE_PREVIEW);
    const ctx = result.ctx;

    const providers = new Map(Object.entries(ctx.rawProviders));
    let addedProviders = 0;
    let updatedProviders = 0;
    let addedModels = 0;
    let replacedModels = 0;

    for (const item of selection) {
      const entry = ctx.providers.find((candidate) => candidate.id === item.id);
      if (!entry) {
        throw new Error(modelImportErrorMessage("invalid", "The selection contains an unknown provider."));
      }
      if (!entry.valid) {
        throw new Error(modelImportErrorMessage("invalid", "The selection contains a provider that cannot be imported."));
      }
      const source = entry.valid;
      const target = providers.get(item.id);
      const relation = relationOf(source, target);
      if (relation.conflict === "provider") {
        throw new Error(modelImportErrorMessage("conflict", PROVIDER_CONFLICT));
      }

      let selectedModels: SourceModel[] = [];
      if (source.catalog) {
        if (item.models !== undefined) {
          throw new Error(modelImportErrorMessage("invalid", "Catalog providers are imported as a whole."));
        }
      } else {
        if (!item.models || item.models.length === 0) {
          throw new Error(modelImportErrorMessage("invalid", "Select at least one model for an explicit provider."));
        }
        const selected = new Set(item.models);
        if (selected.size !== item.models.length) {
          throw new Error(modelImportErrorMessage("invalid", "A model may only be selected once."));
        }
        selectedModels = source.models.filter((model) => selected.has(model.id));
        if (selectedModels.length !== selected.size) {
          throw new Error(modelImportErrorMessage("invalid", "The selection contains an unknown model."));
        }
      }
      if (relation.status === "imported") continue;

      if (target === undefined) {
        const config = source.catalog ? source.config : { ...source.config, models: selectedModels.map((model) => model.config) };
        providers.set(item.id, config);
        addedProviders++;
        addedModels += selectedModels.length;
        continue;
      }

      const targetConfig = record(target);
      const models = targetModelsOf(targetConfig)!;
      let updated = false;
      for (const model of selectedModels) {
        const existing = models.get(model.id);
        if (existing && isDeepStrictEqual(existing, model.config)) continue;
        if (existing && !item.overwrite) {
          throw new Error(
            modelImportErrorMessage("conflict", "An existing model has different settings; confirm overwrite to replace it."),
          );
        }
        models.set(model.id, model.config);
        if (existing) replacedModels++;
        else addedModels++;
        updated = true;
      }
      if (updated) {
        providers.set(item.id, { ...targetConfig, models: [...models.values()] });
        updatedProviders++;
      }
    }

    if (addedProviders + updatedProviders === 0) {
      return { changed: false, addedProviders: 0, updatedProviders: 0, addedModels: 0, replacedModels: 0 };
    }
    const stale = new Error(STALE_PREVIEW);
    try {
      await ctx.editor.edit!(ctx.entry, (current) => {
        // The editor resolves the write layer before invoking this callback, while
        // holding the profile and home locks. Never let a new home override through.
        if (!patchesMatch(ctx.patches) || !isDeepStrictEqual(current, ctx.raw) ||
            !isDeepStrictEqual(occupiedRoutes(ctx.llm, ctx.rawProviders), ctx.occupiedRoutes)) throw stale;
        return structuredClone({ ...current, providers: Object.fromEntries(providers) });
      });
    } catch (error) {
      // A changed patch can invalidate the Loader entry before the callback runs.
      if (error === stale || !patchesMatch(ctx.patches)) throw stale;
      throw new Error(
        modelImportErrorMessage(
          "failed",
          "Writing the active DSH profile failed; the original configuration was kept. Reload the preview and check the provider settings.",
        ),
      );
    }
    return { changed: true, addedProviders, updatedProviders, addedModels, replacedModels };
  }
}
