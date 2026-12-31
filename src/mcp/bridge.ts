import { type McpEngine, ToolError } from "./engine.ts";
import { answer, isRequest } from "./rpc.ts";
import { NAMESPACE } from "./schemas.ts";

export interface AppMcp {
  readonly namespace: string;
  readonly tools: McpEngine["tools"];
  call(name: string, args?: unknown): Promise<unknown>;
}

declare global {
  interface Window {
    __GOAT_APP_MCP__?: AppMcp;
  }
}

/** Errors cross the frame boundary as plain errors with a `code`, as contract 2.3 asks. */
function plainError(error: unknown): Error {
  const source = error instanceof Error ? error : new Error(String(error));
  const details = error instanceof ToolError && error.details ? ` ${JSON.stringify(error.details)}` : "";
  return Object.assign(new Error(source.message + details), { code: error instanceof ToolError ? error.code : "tool_failed" });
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
    void answer(engine, event.data).then((response) => {
      if (response) (source as Window).postMessage(response, origin === "null" ? "*" : origin);
    });
  };
  host.addEventListener("message", onMessage);
  return () => {
    host.removeEventListener("message", onMessage);
    for (const stop of unregister) stop();
    if (host.__GOAT_APP_MCP__ === app) delete host.__GOAT_APP_MCP__;
  };
}
