import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { DEFAULT_STARTUP_TIMEOUT_SECONDS, MAX_STARTUP_TIMEOUT_SECONDS } from "../shared/startup-timeout.js";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createJsonlFramer } from "./jsonl-frames.js";
import { detectDshVersion } from "./dsh-version.js";
import { spawnDsh } from "./dsh-spawn.js";
import { resolveDefaultProfile } from "./default-profile.js";
import { dshProfilePath } from "./dsh-home.js";
import { LEGACY_PROFILE_ENV, PLUGIN_OWNED_ENV, PROFILE_ENV } from "./plugin-env.js";
import { warnToStderr } from "./warnings.js";
import { DEFAULT_PROFILE } from "../shared/profile.js";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type {
  BridgeInitializeResult,
  BridgeMethods,
  BridgeNotifications,
  RpcNotification,
  RpcResponse,
} from "../shared/bridge-protocol.js";

type Method = keyof BridgeMethods;
type Notification = keyof BridgeNotifications;

/**
 * Bridge children that are still running. The exit hook kills them when the
 * plugin worker exits through Node's normal exit path (process.exit or an
 * uncaught exception), so a crashed worker does not leave detached `dsh`
 * children behind. Hard kills bypass JavaScript; those rely on the bridge
 * seeing stdin EOF. Only bridge children are tracked; startup probes are
 * bounded by the caller's abort signal instead.
 */
const liveBridgeChildren = new Set<ChildProcessWithoutNullStreams>();

process.once("exit", () => {
  for (const tracked of liveBridgeChildren) {
    if (tracked.exitCode === null && tracked.signalCode === null) tracked.kill("SIGKILL");
  }
});

function trackBridgeChild(child: ChildProcessWithoutNullStreams): void {
  liveBridgeChildren.add(child);
}

/**
 * Default deadline for one bridge request. `session.list` title folds decode a
 * whole session log per row, so callers list large histories with a wider
 * deadline instead of raising this for every method.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Deadline for listing sessions: a cold title fold costs seconds per hundred sessions. */
export const LIST_SESSIONS_TIMEOUT_MS = 120_000;
/** Deadline for slash commands: `/compact` replies only after DSH finishes the work. */
export const SESSION_COMMAND_TIMEOUT_MS = 30 * 60_000;

/** A bridge request exceeded its deadline; DSH may still be running the underlying work. */
export class BridgeRequestTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`DSH bridge request timed out: ${method}`);
    this.name = "BridgeRequestTimeoutError";
  }
}

export interface DshBridge {
  readonly initialized: BridgeInitializeResult;
  /** The resolved `dsh` executable this bridge was launched with (see `resolveDshLaunch`). */
  readonly executable: string;
  /** Arguments that precede dsh's own arguments, from Paseo's resolved `command`. */
  readonly args?: readonly string[];
  request<Name extends Method>(
    method: Name,
    params: BridgeMethods[Name]["params"],
    timeoutMs?: number,
  ): Promise<BridgeMethods[Name]["result"]>;
  on<Name extends Notification>(
    method: Name,
    listener: (params: BridgeNotifications[Name]) => void,
  ): () => void;
  onFailure(listener: (error: Error) => void): () => void;
  close(): Promise<void>;
}

/** An MCP server mounted through `@deepseek-ai/dsh-mcp-client` for one bridge process. */
export type BridgeMcpServer =
  | {
      serverName: string;
      transport: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | {
      serverName: string;
      transport: "streamable-http";
      url: string;
      headers?: Record<string, string>;
    };

/** Per-session launch choices; each Paseo session owns its bridge process. */
export interface SessionLaunch {
  env?: Readonly<Record<string, string>>;
  /** Store sessions under the bridge's temporary directory, removed on close. */
  ephemeral?: boolean;
  mcpServers?: readonly BridgeMcpServer[];
  /** The `launch` Paseo resolved for the provider connection: command, leading arguments and the complete daemon environment. */
  providerLaunch?: ProviderLaunch;
}

export interface LaunchBridgeOptions extends SessionLaunch {
  /** The configured executable (`PASEO_DSH_EXECUTABLE`, else the plugin setting); it takes precedence over `providerLaunch.command`. */
  executable?: string;
  profile?: string;
  /** Create the profile from the web template when it is missing; only the effective default qualifies. */
  createIfMissing?: boolean;
  /** Start the bridge without subagent initialization or model catalog discovery (read/write settings only). */
  lightweight?: boolean;
  /** Load the catalog without persisting initial subagent selections. */
  skipSubagentInitialization?: boolean;
  bridgeSource: string;
  startupTimeoutMs?: number;
  /** Cancels startup only; a successfully initialized bridge has its own lifecycle. */
  signal?: AbortSignal;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

const MAX_STDERR = 16_384;

/** The environment a bridge launches with: Paseo's provider launch, then this session's own values. */
export function bridgeEnv(options: SessionLaunch): Readonly<Record<string, string | undefined>> {
  const session = Object.entries(options.env ?? {}).filter(([key]) => !PLUGIN_OWNED_ENV.has(key));
  return { ...(options.providerLaunch?.env ?? process.env), ...Object.fromEntries(session) };
}

/** The official DSH profile template the default profile is created from. */
export const DEFAULT_PROFILE_TEMPLATE = "web";
/**
 * Rows of the web template that serve a browser-facing surface. The bridge is
 * this profile's surface, so the launcher disables them in every bridge patch.
 * `api-remotes` forwards `approval/request` and `user-questions/request` to
 * browser clients ahead of the bridge; with no browser attached those requests
 * would wait forever, so it is disabled with the rest.
 */
export const DISABLED_SURFACE_ROWS = ["web-startup", "webserver", "web-runtime", "connection", "api-remotes"] as const;

/** The bridge patch: surface rows disabled, session overrides, then the bridge itself. */
export function createBridgePatch(options: {
  profile: string;
  bridgePath: string;
  sessionsRoot?: string;
  mcpServers?: readonly BridgeMcpServer[];
  lightweight?: boolean;
  skipSubagentInitialization?: boolean;
}): unknown[] {
  return [
    ...DISABLED_SURFACE_ROWS.map((id) => ({ id, disabled: true })),
    ...(options.sessionsRoot
      ? [{ id: "session-persistence-jsonl", config: { root: options.sessionsRoot } }]
      : []),
    {
      insert: [
        { id: "paseo-dsh-bridge", name: options.bridgePath, config: {
          profile: options.profile,
          ...(options.mcpServers?.length ? { mcpServers: options.mcpServers } : {}),
          ...(options.lightweight ? { lightweight: true } : {}),
          ...(options.skipSubagentInitialization ? { skipSubagentInitialization: true } : {}),
        } },
      ],
    },
  ];
}

/**
 * Make sure the profile exists before DSH is started with it. A profile counts
 * as existing only when its directory holds a manifest. The effective default
 * profile is created once from the official web template; a profile chosen
 * through the plugin's profile environment variable or the settings screen is
 * reported instead. A non-empty directory without a manifest is reported too,
 * never replaced.
 */
export async function ensureDshProfile(options: {
  executable: string;
  args?: readonly string[];
  profile: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Whether a missing profile may be created. The caller sets this only for the effective default profile. */
  createIfMissing: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  options.signal?.throwIfAborted();
  if (options.profile.trim().toLowerCase() === "desktop") {
    const target = await resolveDefaultProfile(options.env);
    throw new Error(
      `DSH reserves the "desktop" profile for DSH Desktop, so this plugin cannot launch it. ` +
        `Copy the model provider entries you need (for example "llm-pi-ai" and "agent-default-model") from DSH Desktop's ` +
        `desktop profile (usually "${path.join(dshProfilePath(options.env, "desktop"), "cordis.patch.yml")}") into the active plugin profile's ` +
        `cordis.patch.yml ("${path.join(dshProfilePath(options.env, target), "cordis.patch.yml")}"), or leave the Profile setting blank ` +
        `and unset ${PROFILE_ENV} / ${LEGACY_PROFILE_ENV} to use the plugin's own profile. Restart the daemon after changing ` +
        `environment variables. See the installation guide's section on sharing model providers with other DSH profiles.`,
    );
  }
  const directory = dshProfilePath(options.env, options.profile);
  const exists = await isProfileDirectory(directory);
  options.signal?.throwIfAborted();
  if (exists) return;
  if (!options.createIfMissing) {
    throw new Error(
      `DSH profile "${options.profile}" is not usable at ${directory} (no package.json). ` +
        `Create it with \`dsh --profile ${options.profile} --from-default-profile ${DEFAULT_PROFILE_TEMPLATE} --dump-config\`, ` +
        `or clear the profile in the DeepSeek Harness plugin settings and unset ${PROFILE_ENV} / ${LEGACY_PROFILE_ENV} ` +
        `to let the plugin use its default profile.`,
    );
  }
  if (!(await isMissingOrEmpty(directory))) {
    throw new Error(
      `DSH profile "${options.profile}" is not usable at ${directory}: the target has no package.json and is not an empty directory. ` +
        `Move it aside or create the profile there manually; the plugin will not replace a non-empty directory.`,
    );
  }
  // Share creation only within the same cancellation scope.
  let creations = profileCreations.get(directory);
  if (!creations) {
    creations = new Map();
    profileCreations.set(directory, creations);
  }
  let creation = creations.get(options.signal);
  if (!creation) {
    const scope = creations;
    creation = runProfileInit(
      options.executable,
      options.args ?? [],
      options.profile,
      options.env,
      options.timeoutMs ?? 60_000,
      options.signal,
    ).finally(() => {
      scope.delete(options.signal);
      if (scope.size === 0) profileCreations.delete(directory);
    });
    creations.set(options.signal, creation);
  }
  await creation;
  options.signal?.throwIfAborted();
  const created = await isProfileDirectory(directory);
  options.signal?.throwIfAborted();
  if (!created) {
    throw new Error(`DSH did not create a usable "${options.profile}" profile at ${directory} (no package.json)`);
  }
}

const profileCreations = new Map<string, Map<AbortSignal | undefined, Promise<void>>>();

/**
 * DSH boots a profile only when its directory holds a manifest. Presence, not
 * parseability: a corrupt manifest must surface DSH's own error instead of
 * letting `--from-default-profile` replace a directory the user still owns.
 */
async function isProfileDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(path.join(directory, "package.json"))).isFile();
  } catch {
    return false;
  }
}

/** A profile may be created only where nothing exists yet or the directory is empty. */
async function isMissingOrEmpty(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    // Only a missing path is safe to create. A file target, a permissions
    // failure or any other error must keep the directory untouched.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function runProfileInit(
  executable: string,
  leadingArgs: readonly string[],
  profile: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawnDsh(
      executable,
      [...leadingArgs, "--profile", profile, "--from-default-profile", DEFAULT_PROFILE_TEMPLATE, "--dump-config"],
      { env, stdio: ["ignore", "ignore", "pipe"], signal, killSignal: "SIGKILL" },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR);
    });
    let failure: Error | undefined;
    const timeout = setTimeout(() => {
      failure = new Error(`Creating the DSH "${profile}" profile timed out after ${timeoutMs}ms`);
      child.kill("SIGKILL");
    }, timeoutMs);
    child.once("error", (error) => {
      failure = error;
    });
    // Abort emits error before the killed process has exited; wait for close.
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else
        reject(
          new Error(
            `Creating the DSH "${profile}" profile failed ${signal ? `from ${signal}` : `with code ${String(code)}`}` +
              (stderr.trim() ? `: ${stderr.trim()}` : ""),
          ),
        );
    });
  });
}

/** The command and leading arguments that start dsh. */
export interface DshLaunch {
  command: string;
  args: readonly string[];
}

/**
 * The dsh launch, by precedence: a non-blank configured executable (`PASEO_DSH_EXECUTABLE`,
 * else the plugin setting; see `mergeDshConfigured`), then the `launch` Paseo
 * resolved from `command` / `agents.providers.dsh-pi.command`, then `dsh` from
 * `PATH`. `launch.args` belong to `launch.command`, so they are dropped when
 * the environment variable wins.
 */
export function resolveDshLaunch(configured: string | undefined, launch?: Pick<ProviderLaunch, "command" | "args">): DshLaunch {
  const override = configured?.trim();
  if (override) return { command: override, args: [] };
  if (launch) return { command: launch.command, args: launch.args };
  return { command: "dsh", args: [] };
}

/** The `dsh` executable chosen by `resolveDshLaunch`. */
export function resolveDshExecutable(configured: string | undefined, launch?: Pick<ProviderLaunch, "command" | "args">): string {
  return resolveDshLaunch(configured, launch).command;
}

/** Text for diagnostics: the command line with its leading arguments. */
export function describeDshLaunch(launch: DshLaunch): string {
  return [launch.command, ...launch.args].join(" ");
}

/** Row ids found in a dumped DSH configuration, in YAML (`id: x`) or JSON (`"id": "x"`) form. */
export function dumpedRowIds(dump: string): Set<string> {
  const ids = new Set<string>();
  for (const match of dump.matchAll(/(?:^|[\s{,\-])["']?id["']?\s*:\s*["']?([A-Za-z0-9_.@/-]+)["']?/gm)) {
    ids.add(match[1]!);
  }
  return ids;
}

/** The surface rows the launcher disables that the dumped configuration does not contain. */
export function missingSurfaceRows(dump: string): string[] {
  const present = dumpedRowIds(dump);
  return DISABLED_SURFACE_ROWS.filter((row) => !present.has(row));
}

/**
 * Fail loudly when the profile no longer has a row the launcher disables.
 * Disabling an absent row has no effect, so a renamed row would leave the
 * browser surface running beside the bridge. Returns normally when the dump
 * cannot be obtained or is empty: the guard has no evidence then, and the real
 * launch reports its own errors.
 */
export async function assertSurfaceRowsPresent(options: {
  launch: DshLaunch;
  profile: string;
  env: Readonly<Record<string, string | undefined>>;
  dshVersionOf: (launch: DshLaunch) => Promise<string>;
  dump?: (launch: DshLaunch, profile: string, env: Readonly<Record<string, string | undefined>>, signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
}): Promise<void> {
  options.signal?.throwIfAborted();
  const dump = await (options.dump ?? dumpProfileConfig)(options.launch, options.profile, options.env, options.signal).catch(() => "");
  options.signal?.throwIfAborted();
  if (!dump.trim()) return;
  const missing = missingSurfaceRows(dump);
  if (missing.length === 0) return;
  const version = (await options.dshVersionOf(options.launch).catch(() => "")) || "unknown";
  options.signal?.throwIfAborted();
  throw new Error(
    `DSH ${version} profile "${options.profile}" has no ${missing.map((row) => `"${row}"`).join(", ")} row. ` +
      `This plugin needs a profile created from the DSH web template (the default profile is "${DEFAULT_PROFILE}") ` +
      `because it disables ${DISABLED_SURFACE_ROWS.join(", ")} to keep the web surface from running beside the bridge. ` +
      `Install the dsh line this plugin release supports, or choose a web-template profile (leave Profile blank and unset ` +
      `${PROFILE_ENV} / ${LEGACY_PROFILE_ENV} to use the default). ` +
      `If the model providers you need are configured in another profile, merge those entries into the web-template profile's cordis.patch.yml.`,
  );
}

/** `dsh --profile <profile> --dump-config` stdout; rejects when dsh fails or exceeds the timeout. */
function dumpProfileConfig(
  launch: DshLaunch,
  profile: string,
  env: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawnDsh(launch.command, [...launch.args, "--profile", profile, "--dump-config"], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
      signal,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-1_048_576);
    });
    let failure: Error | undefined;
    const timeout = setTimeout(() => {
      failure = new Error("dsh --dump-config timed out");
      child.kill("SIGKILL");
    }, 20_000);
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (failure) reject(failure);
      else if (code === 0) resolve(stdout);
      else reject(new Error(`dsh --dump-config exited with code ${String(code)}`));
    });
  });
}

/** Names of host services or methods the bridge needs that the handshake reported missing. */
export function assertBridgeHandshake(initialized: BridgeInitializeResult, dshVersion: string): void {
  if (initialized.protocolVersion !== 1) {
    throw new Error(`Unsupported DSH bridge protocol ${initialized.protocolVersion}`);
  }
  const missing = initialized.missing ?? [];
  if (missing.length === 0) return;
  throw new Error(
    `DSH ${dshVersion || "unknown"} does not provide what the bridge depends on: ${missing.join(", ")}. ` +
      `This dsh does not match the plugin; install the dsh line this plugin release supports.`,
  );
}

export async function launchDshBridge(options: LaunchBridgeOptions): Promise<DshBridge> {
  const { signal } = options;
  signal?.throwIfAborted();
  const launch = resolveDshLaunch(options.executable, options.providerLaunch);
  const env = bridgeEnv(options);
  const explicit = options.profile?.trim();
  const profile = explicit || await resolveDefaultProfile(env, warnToStderr);
  signal?.throwIfAborted();
  await ensureDshProfile({
    executable: launch.command,
    args: launch.args,
    profile,
    env,
    createIfMissing: options.createIfMissing ?? (!explicit && profile === DEFAULT_PROFILE),
    signal,
  });
  signal?.throwIfAborted();
  await assertSurfaceRowsPresent({
    launch,
    profile,
    env,
    signal,
    dshVersionOf: (target) => detectDshVersion(target.command, { args: target.args, env, signal }),
  });
  signal?.throwIfAborted();
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-dsh-direct-"));
  let client: JsonlBridgeClient | undefined;
  let abortStartup: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    const bridgePath = path.join(directory, "dsh-bridge.mjs");
    const patchPath = path.join(directory, "patch.json");
    await writeFile(bridgePath, options.bridgeSource, { mode: 0o600 });
    signal?.throwIfAborted();
    await writeFile(
      patchPath,
      JSON.stringify(
        createBridgePatch({
          profile,
          bridgePath,
          sessionsRoot: options.ephemeral ? path.join(directory, "sessions") : undefined,
          mcpServers: options.mcpServers,
          lightweight: options.lightweight,
          skipSubagentInitialization: options.skipSubagentInitialization,
        }),
      ),
      { mode: 0o600 },
    );
    signal?.throwIfAborted();
    const child = spawnDsh(launch.command, [...launch.args, "--profile", profile, "--patch", patchPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    client = new JsonlBridgeClient(child, directory, launch);
    // Startup owns no session yet. Kill immediately within the host's unload grace period.
    abortStartup = () => { child.kill("SIGKILL"); };
    signal?.addEventListener("abort", abortStartup, { once: true });
    if (signal?.aborted) abortStartup();
    await client.waitUntilReady(options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_SECONDS * 1000);
    signal?.throwIfAborted();
    client.initialized = await client.request("bridge.initialize", {});
    signal?.throwIfAborted();
    if (client.initialized.protocolVersion !== 1 || (client.initialized.missing?.length ?? 0) > 0) {
      const version = await detectDshVersion(launch.command, { args: launch.args, env, signal }).catch(() => "");
      signal?.throwIfAborted();
      assertBridgeHandshake(client.initialized, version);
    }
    return client;
  } catch (error) {
    if (client) {
      if (signal?.aborted) await client.abortStartup();
      else await client.close();
    } else await rm(directory, { recursive: true, force: true });
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (abortStartup) signal?.removeEventListener("abort", abortStartup);
  }
}

/**
 * Diagnostic text for a stdout line that is not a protocol frame. Size plus a
 * short digest identify the line while repeating, without copying history text,
 * source code or credentials carried by the payload into the daemon log.
 */
export function describeIgnoredFrame(line: string): string {
  const digest = createHash("sha256").update(line).digest("hex").slice(0, 12);
  return `[paseo-dsh-direct] ignored dsh stdout: ${line.length} chars sha256:${digest}`;
}

/**
 * Diagnostic text for an `id: null` error response from the bridge. Only a
 * numeric JSON-RPC error code is surfaced: V8's `JSON.parse` message embeds a
 * slice of the unparseable request, which can carry prompt or history text.
 */
export function describeNullIdResponse(message: Record<string, unknown>): string | undefined {
  const error = message.error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "number" || !Number.isFinite(code)) return undefined;
  return `[paseo-dsh-direct] bridge rejected a request (code ${code})`;
}

/**
 * Parse one stdout line from the bridge process. `undefined` means the line is
 * not a protocol message: dsh also writes its own logs to stdout (for example
 * the model-catalog line the deepseek-account provider emits), and such a line
 * must not fail the bridge.
 */
export function parseBridgeLine(line: string): RpcResponse | RpcNotification | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RpcResponse | RpcNotification)
    : undefined;
}

/** The ready-deadline error; at the policy maximum, name a different cause instead of a larger value. */
export function startupTimeoutError(timeoutMs: number): Error {
  const advice =
    timeoutMs >= MAX_STARTUP_TIMEOUT_SECONDS * 1000
      ? `Startup timeout is already at its ${MAX_STARTUP_TIMEOUT_SECONDS}s maximum; the bridge may be failing for another reason.`
      : `If dsh is slow to start, adjust Startup timeout in the DeepSeek Harness plugin's Connection settings (1-${MAX_STARTUP_TIMEOUT_SECONDS}s) and retry.`;
  return new Error(`DSH bridge did not become ready within ${timeoutMs}ms. ${advice}`);
}

class JsonlBridgeClient implements DshBridge {
  initialized!: BridgeInitializeResult;
  readonly executable: string;
  readonly args: readonly string[];
  private nextId = 1;
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly notifications = new Map<string, Set<(params: never) => void>>();
  private readonly failures = new Set<(error: Error) => void>();
  private ready = false;
  private terminalError: Error | null = null;
  private stderr = "";
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private readonly exited: Promise<void>;
  private resolveExited!: () => void;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly temporaryDirectory: string,
    launch: DshLaunch,
  ) {
    this.executable = launch.command;
    this.args = launch.args;
    trackBridgeChild(child);
    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve;
    });
    const frames = createJsonlFramer((line) => this.acceptLine(line));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => frames.push(chunk));
    child.stdout.once("end", () => frames.flush());
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-MAX_STDERR);
    });
    child.once("error", (error) => {
      this.fail(error);
    });
    child.once("exit", (code, signal) => {
      liveBridgeChildren.delete(child);
      const suffix = this.stderr.trim() ? `: ${this.stderr.trim()}` : "";
      this.fail(
        new Error(
          `DSH bridge exited ${signal ? `from ${signal}` : `with code ${String(code)}`}${suffix}`,
        ),
      );
      this.resolveExited();
    });
    child.once("close", () => {
      liveBridgeChildren.delete(child);
      frames.flush();
      this.resolveExited();
    });
  }

  async waitUntilReady(timeoutMs: number): Promise<void> {
    if (this.ready) return;
    if (this.terminalError) throw this.terminalError;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        releaseReady();
        releaseFailure();
        reject(startupTimeoutError(timeoutMs));
      }, timeoutMs);
      const releaseReady = this.on("bridge.ready", () => {
        clearTimeout(timeout);
        releaseReady();
        releaseFailure();
        resolve();
      });
      const releaseFailure = this.onFailure((error) => {
        clearTimeout(timeout);
        releaseReady();
        releaseFailure();
        reject(error);
      });
    });
  }

  request<Name extends Method>(
    method: Name,
    params: BridgeMethods[Name]["params"],
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<BridgeMethods[Name]["result"]> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.closing && method !== "bridge.shutdown") {
      return Promise.reject(new Error("DSH bridge is closing"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeRequestTimeoutError(method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timeout });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      this.child.stdin.write(payload, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (pending) clearTimeout(pending.timeout);
        this.pending.delete(id);
        reject(error);
      });
    }) as Promise<BridgeMethods[Name]["result"]>;
  }

  on<Name extends Notification>(
    method: Name,
    listener: (params: BridgeNotifications[Name]) => void,
  ): () => void {
    const listeners = this.notifications.get(method) ?? new Set();
    listeners.add(listener as (params: never) => void);
    this.notifications.set(method, listeners);
    return () => listeners.delete(listener as (params: never) => void);
  }

  onFailure(listener: (error: Error) => void): () => void {
    this.failures.add(listener);
    if (this.terminalError) queueMicrotask(() => listener(this.terminalError!));
    return () => this.failures.delete(listener);
  }

  abortStartup(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
      await this.exited;
      await rm(this.temporaryDirectory, { recursive: true, force: true });
    })();
    return this.closePromise;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (!this.terminalError) {
        await Promise.race([
          this.request("bridge.shutdown", {}).catch(() => undefined),
          delay(500),
        ]);
      }
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill("SIGTERM");
        await Promise.race([this.exited, delay(1_000)]);
      }
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill("SIGKILL");
        await Promise.race([this.exited, delay(1_000)]);
      }
      await rm(this.temporaryDirectory, { recursive: true, force: true });
    })();
    return this.closePromise;
  }

  private acceptLine(line: string): void {
    if (!line.trim()) return;
    const message = parseBridgeLine(line);
    if (message === undefined) {
      // stdout carries the protocol, but dsh writes its own logs there too.
      // Keep the bridge alive instead of failing every provider snapshot on one
      // log line, and never echo the frame itself: history text, source code and
      // credentials travel through this pipe, so only its size and digest are
      // recorded.
      process.stderr.write(`${describeIgnoredFrame(line)}\n`);
      return;
    }
    if ("id" in message) {
      if (message.id === null) {
        // The bridge answers a request it could not parse with an unknown id.
        // Surface only the error code: V8's JSON.parse message embeds a slice of
        // the raw request, which can carry prompt or history text.
        const diagnostic = describeNullIdResponse(message as Record<string, unknown>);
        if (diagnostic) process.stderr.write(`${diagnostic}\n`);
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      if ("error" in message) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === "bridge.ready") this.ready = true;
    for (const listener of this.notifications.get(message.method) ?? []) {
      listener(message.params as never);
    }
  }

  private fail(error: Error): void {
    if (this.terminalError) return;
    this.terminalError = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.closing) for (const listener of this.failures) listener(error);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
