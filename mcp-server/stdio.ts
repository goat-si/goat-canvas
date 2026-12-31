import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { McpEngine } from "../src/mcp/engine.ts";
import { answer, isRequest } from "../src/mcp/rpc.ts";

/** MCP over stdio: one JSON message a line. Calls run in order, so that a read after a patch sees the patch. */
export async function serve(engine: McpEngine, input: Readable, output: Writable): Promise<void> {
  const send = (message: unknown) => output.write(`${JSON.stringify(message)}\n`);
  for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON" } });
      continue;
    }
    if (!isRequest(message)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Not a JSON-RPC 2.0 request" } });
      continue;
    }
    const response = await answer(engine, message);
    if (response) send(response);
  }
}
