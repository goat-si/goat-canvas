import { callForMcp, type McpEngine } from "./engine.ts";

export interface RpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}
export type RpcResponse = { readonly jsonrpc: "2.0"; readonly id: string | number | null } & ({ readonly result: unknown } | { readonly error: { code: number; message: string } });

export const SERVER_INFO = { name: "goat-canvas", title: "GOAT Canvas", version: "0.2.0" };
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const INSTRUCTIONS = [
  "GOAT Canvas is a sanitized HTML/CSS visual design canvas with pages, artboards, layers, reusable components, and $token design tokens.",
  "Call read_guide({ topic: \"canvas-instructions\" }) first for full authoring instructions (other topics: tokens-and-themes, components-and-overrides, tailwind-and-export, layout-and-typography).",
  "Workflow: inspect with list_frames, read_layers, find_layers, measure_layers, read_styles, list_tokens, and list_fonts; change with patch_layers, import_html (plain HTML+Tailwind only, <=512 KiB), patch_tokens, and patch_pages; export with read_code; verify visually with screenshot.",
  "Concurrency & safety: pass expectedRev (number or {artboardId: rev}) on layer/component/page mutations and expectedTokenHash (from contentHash.tokens) on patch_tokens. A change is answered after it is saved. Each artboard is saved on its own, and artboards in the answer names the outcome of each. Use the IDs from the answer. Disallowed HTML/CSS is stripped into dropped[]; JSX expressions are rejected with jsx_not_supported.",
].join("\n");

export function isRequest(value: unknown): value is RpcRequest {
  return typeof value === "object" && value !== null && (value as RpcRequest).jsonrpc === "2.0" && typeof (value as RpcRequest).method === "string";
}

/** The MCP methods both doors with JSON-RPC share. Answers null to a notification. */
export async function answer(engine: McpEngine, request: RpcRequest): Promise<RpcResponse | null> {
  if (request.id === undefined || request.id === null) return null;
  const reply = (result: unknown): RpcResponse => ({ jsonrpc: "2.0", id: request.id!, result });
  const fail = (code: number, message: string): RpcResponse => ({ jsonrpc: "2.0", id: request.id!, error: { code, message } });
  switch (request.method) {
    case "initialize": {
      const asked = String(request.params?.protocolVersion ?? "");
      return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: engine.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          readOnly: tool.readOnly,
          annotations: { ...tool.annotations },
          inputSchema: tool.inputSchema,
        })),
      });
    case "tools/call": {
      const name = request.params?.name;
      return typeof name === "string" ? reply(await callForMcp(engine, name, request.params?.arguments)) : fail(-32602, "name is missing");
    }
    default:
      return fail(-32601, `Unknown method ${request.method}`);
  }
}
