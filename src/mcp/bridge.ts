import { type McpEngine, ToolError } from "./engine.ts";
import { answer, isRequest } from "./rpc.ts";
import { NAMESPACE } from "./schemas.ts";

export interface AppMcp {
  readonly namespace: string;
  readonly tools: McpEngine["tools"];
  call(name: string, args?: unknown): Promise<unknown>;
}

export interface StructuredBridgeError extends Error {
  readonly error: string;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

declare global {
  interface Window {
    __GOAT_APP_MCP__?: AppMcp;
  }
}

function cloneDetails(details: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  if (!details) return undefined;
  try {
    return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Preserves structured error fields (`error`, `code`, `message`, `details`) across the bridge boundary,
 * while also appending serialized details to `message` so host relays forwarding only `{ code, message }`
 * retain `currentRev`, `path`, `allowed`, `hint`, and `inUse`.
 */
export function plainError(error: unknown): StructuredBridgeError {
  const source = error instanceof Error ? error : new Error(String(error));
  const code = error instanceof ToolError ? error.code : "tool_failed";
  const details = error instanceof ToolError ? cloneDetails(error.details) : undefined;
  const suffix = details ? ` ${JSON.stringify(details)}` : "";
  return Object.assign(new Error(source.message + suffix), {
    error: code,
    code,
    ...(details ? { details } : {}),
  });
}

/**
 * Opens the engine to the outside: `window.goat.tools.handle` for GOAT, `window.__GOAT_APP_MCP__` for scripts in the same
 * page, and JSON-RPC over `postMessage`. Returns the function that closes all three.
 */
export function openBridge(engine: McpEngine, host: Window = window): () => void {
  const unregister: (() => void)[] = [];
  const relay = host.goat?.tools;
  if (typeof relay?.handle === "function") {
    for (const tool of engine.tools) {
      const stop = relay.handle(tool.name, (args) => engine.call(tool.name, args).catch((error) => Promise.reject(plainError(error))));
      if (typeof stop === "function") unregister.push(stop);
    }
  }
  const app: AppMcp = { namespace: NAMESPACE, tools: engine.tools, call: (name, args) => engine.call(name, args) };
  host.__GOAT_APP_MCP__ = app;

  // Another page that opens or embeds the canvas must not read or change designs. Only this window itself is heard, and
  // the parent when GOAT's bridge shows that the parent is GOAT.
  const onMessage = (event: MessageEvent) => {
    const fromSelf = event.source === host && event.origin === host.location.origin;
    const fromGoat = host.parent !== host && event.source === host.parent && host.goat !== undefined;
    if ((!fromSelf && !fromGoat) || !isRequest(event.data)) return;
    const { source, origin } = event;
    const targetOrigin = origin === "null" ? "*" : origin;
    void answer(engine, event.data).then((response) => {
      if (!response) return;
      try {
        (source as Window).postMessage(response, targetOrigin);
      } catch (postError) {
        const message = postError instanceof Error ? postError.message : "Response could not be cloned";
        (source as Window).postMessage({ jsonrpc: "2.0", id: response.id, error: { code: -32603, message } }, targetOrigin);
      }
    });
  };
  host.addEventListener("message", onMessage);
  return () => {
    host.removeEventListener("message", onMessage);
    for (const stop of unregister) stop();
    if (host.__GOAT_APP_MCP__ === app) delete host.__GOAT_APP_MCP__;
  };
}
