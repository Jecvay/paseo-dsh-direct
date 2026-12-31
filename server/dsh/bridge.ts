import { createJsonlFramer } from "../jsonl-frames.js";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  BridgeMethods,
  RpcRequest,
} from "../../shared/bridge-protocol.js";
import type { BridgeMcpServer } from "../bridge-client.js";
import type { HostContext, HostHelpers, McpServerHandles } from "./host.js";
import { BridgeService } from "./service.js";

export const name = "paseo-dsh-bridge";
export const inject = [
  "agents",
  "sessionQuery",
  "agentPresets",
  "llm",
];

/** Keep stack traces off the wire and redact common credential representations. */
export function safeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : "DSH operation failed";
  return raw
    .replace(/\b(?:sk-|Bearer\s+)[A-Za-z0-9_.\-]+/gi, "[redacted]")
    .replace(
      /((?:api[_-]?key|authorization|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    .slice(0, 1000);
}

const METHODS = new Set<keyof BridgeMethods>([
  "bridge.initialize",
  "bridge.shutdown",
  "subagent.settings.read",
  "subagent.settings.save",
  "model-import.preview",
  "model-import.apply",
  "session.list",
  "session.read",
  "session.open",
  "session.close",
  "session.prompt",
  "session.steer",
  "session.configure",
  "session.rename",
  "session.commands",
  "session.command",
  "session.cancel",
  "session.can_stop_runtime",
  "session.jobs.list",
  "session.jobs.output",
  "session.jobs.kill",
  "interaction.respond",
]);

export function parseRequest(line: string): RpcRequest {
  // Prompts carry base64 images.
  if (line.length > 64 * 1024 * 1024) throw new Error("Request too large");
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid JSON-RPC request");
  }
  const request = value as Record<string, unknown>;
  if (
    request.jsonrpc !== "2.0" ||
    (typeof request.id !== "number" && typeof request.id !== "string") ||
    (typeof request.id === "number" && !Number.isSafeInteger(request.id)) ||
    typeof request.method !== "string" ||
    !METHODS.has(request.method as keyof BridgeMethods) ||
    (request.params !== undefined &&
      (!request.params ||
        typeof request.params !== "object" ||
        Array.isArray(request.params)))
  ) {
    throw new Error("Invalid or unsupported JSON-RPC request");
  }
  return {
    jsonrpc: "2.0",
    id: request.id,
    method: request.method as keyof BridgeMethods,
    ...(request.params === undefined
      ? {}
      : { params: request.params as Record<string, unknown> }),
  };
}

export async function apply(
  ctx: HostContext,
  config: {
    profile?: string;
    imagesDir?: string;
    mcpServers?: BridgeMcpServer[];
    lightweight?: boolean;
    skipSubagentInitialization?: boolean;
  } = {},
): Promise<void> {
  // Resolve only inside the DSH child, against its own installed closure.
  // Paseo never imports or bundles a second copy of these runtime services.
  const bin = process.argv[1];
  let helpers: HostHelpers | undefined;
  let mcpServers: McpServerHandles | undefined;
  let parseEntryYaml: ((text: string) => unknown) | undefined;
  if (bin) {
    const requireHost = createRequire(realpathSync(bin));
    const module: unknown = await import(
      pathToFileURL(requireHost.resolve("@deepseek-ai/dsh-agent")).href
    );
    if (config.lightweight) {
      try {
        const include: unknown = await import(
          pathToFileURL(requireHost.resolve("@deepseek-ai/cordis-plugin-include")).href
        );
        if (
          typeof include === "object" &&
          include !== null &&
          "parseEntryYaml" in include &&
          typeof include.parseEntryYaml === "function"
        ) {
          parseEntryYaml = include.parseEntryYaml as (text: string) => unknown;
        }
      } catch {
        /* Import is optional when the installed DSH omits its config parser. */
      }
    }
    if (config.mcpServers?.length) {
      // Mount in the DSH runtime so each status handle tracks its own live definitions
      // across reconnects. Cordis disposes the child Fibers with this bridge.
      const client = await import(pathToFileURL(requireHost.resolve("@deepseek-ai/dsh-mcp-client")).href);
      if (!ctx.isolate) throw new Error("DSH MCP servers require an isolated Cordis service");
      const host = new client.McpClientHost(ctx.isolate("mcpClientHost"));
      const handles = new Map<string, { registers(definition: object): boolean }>();
      await Promise.all(config.mcpServers.map(async (server) => {
        // Eager mode registers remote tools directly, including any tool named load_tools.
        const validated = host.validate({ ...server, toolLoading: "eager" }, ["paseo", "mcpServers", server.serverName]);
        const instance = host.mount(validated);
        handles.set(server.serverName, await instance.ready);
      }));
      mcpServers = handles;
    }
    if (
      typeof module === "object" &&
      module !== null &&
      "installModelSelection" in module &&
      typeof module.installModelSelection === "function"
    )
      helpers = module as HostHelpers;
  }
  // One ordered output for every message the bridge emits. A notification that
  // has to materialize images first resolves on this chain, so a later RPC
  // response cannot overtake the event it belongs to. The chain never rejects:
  // a failed notification is reported on stderr and the queue keeps going.
  let outputChain: Promise<void> = Promise.resolve();
  const write = (value: unknown, flushed?: () => void): Promise<void> =>
    new Promise((resolve) => {
      process.stdout.write(`${JSON.stringify(value)}\n`, () => {
        flushed?.();
        resolve();
      });
    });
  const enqueue = (value: unknown | Promise<unknown>, flushed?: () => void): Promise<void> => {
    const settled = Promise.resolve(value).catch((error: unknown) => {
      process.stderr.write(`paseo-dsh-bridge: ${safeError(error)}\n`);
      return undefined;
    });
    const next = outputChain.then(async () => {
      const payload = await settled;
      if (payload !== undefined) await write(payload, flushed);
    });
    outputChain = next;
    return next;
  };
  const send = (value: unknown, flushed?: () => void) => {
    void enqueue(value, flushed);
  };
  const service = new BridgeService(
    ctx,
    // Reserve output order immediately, then resolve the complete params before
    // serializing. No notification field crosses the wire as a promise.
    (method, params) =>
      enqueue(
        (async () => ({
          jsonrpc: "2.0",
          method,
          params: await params,
        }))(),
      ),
    config.imagesDir ?? defaultImagesDir(),
    config.profile,
    helpers,
    mcpServers,
    {
      parseEntryYaml,
      lightweight: config.lightweight === true,
      skipSubagentInitialization: config.skipSubagentInitialization === true,
    },
  );
  let detachInput: (() => void) | undefined;
  let disposed = false;
  const activeIds = new Set<string | number>();
  const exit = (code: number) => ctx.get("appExit")?.(code);
  const onReady = ctx.get("appReady");
  if (!onReady || !ctx.get("appExit"))
    throw new Error("Paseo bridge requires the DSH profile launcher");
  const removeReady = onReady.onReady(() => {
    if (disposed) return;
    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let request: RpcRequest;
      try {
        request = parseRequest(line);
        if (activeIds.has(request.id))
          throw new Error("Request id is already active");
      } catch (error) {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: safeError(error) },
        });
        return;
      }
      activeIds.add(request.id);
      void service
        .handle(request.method, request.params)
        .then(
          (result) => {
            send(
              { jsonrpc: "2.0", id: request.id, result },
              request.method === "bridge.shutdown" ? () => exit(0) : undefined,
            );
          },
          (error) =>
            send({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32000, message: safeError(error) },
            }),
        )
        .finally(() => activeIds.delete(request.id));
    };
    const frames = createJsonlFramer(handleLine);
    const onData = (chunk: string) => frames.push(chunk);
    const onEnd = () => {
      detachInput?.();
      frames.flush();
      if (disposed) return;
      void service.shutdown().then(
        () => exit(0),
        () => exit(1),
      );
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
    // A previous apply() paused stdin on dispose; a paused stream does not
    // resume just because a data listener is attached again.
    process.stdin.resume();
    detachInput = () => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      // readline.close() paused stdin, which let the event loop drain after the
      // host disposed this effect; a detached flowing stream would keep it open.
      process.stdin.pause();
    };
    send({
      jsonrpc: "2.0",
      method: "bridge.ready",
      params: { protocolVersion: 1 },
    });
  });
  ctx.effect(
    () => async () => {
      disposed = true;
      removeReady();
      detachInput?.();
      await service.shutdown();
    },
    "paseo-dsh-bridge",
  );
}

/**
 * Directory where tool-result images are written for Paseo to read. A stable
 * per-user path, not a temporary directory: Paseo keeps the image URL in its
 * timeline, and a path under `tmp` can be cleared while the session is still
 * on screen. Re-materializing the same image reuses the content-addressed file.
 */
function defaultImagesDir(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(base, "paseo-dsh-direct", "images");
}
