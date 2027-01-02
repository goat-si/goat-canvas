import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOLS } from "../../src/mcp/schemas.ts";

interface JsonRpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly result?: any;
  readonly error?: { code: number; message: string };
}

class StdioHarness {
  readonly proc: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string | number, (msg: JsonRpcMessage) => void>();
  private readonly stray: JsonRpcMessage[] = [];
  readonly stderr: string[] = [];

  constructor(args: string[]) {
    this.proc = spawn(process.execPath, ["mcp-server/index.ts", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as JsonRpcMessage;
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const resolve = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        resolve(msg);
      } else {
        this.stray.push(msg);
      }
    });
    this.proc.stderr.on("data", (chunk) => this.stderr.push(String(chunk)));
  }

  request(id: number, method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for JSON-RPC id=${id} (${method})`)), 10_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  }

  get strayMessages(): readonly JsonRpcMessage[] {
    return this.stray;
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("exit", () => resolve());
      setTimeout(() => {
        this.proc.kill("SIGTERM");
        resolve();
      }, 2000);
    });
  }
}

describe("mcp-server raw stdio JSON-RPC integration", () => {
  let dir = "";
  let harness: StdioHarness | null = null;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "goat-canvas-stdio-"));
  });

  afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = null;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("handles initialize, notifications/initialized, tools/list, and tools/call end-to-end", async () => {
    const docPath = join(dir, "canvas.json");
    harness = new StdioHarness(["--doc", docPath, "--demo"]);

    // 1. initialize
    const init = await harness.request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "stdio-test", version: "1.0.0" },
    });
    expect(init.error).toBeUndefined();
    expect(init.result).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "goat-canvas", title: "GOAT Canvas" },
    });

    // 2. notifications/initialized (must NOT produce any stdout message; verify via subsequent ping)
    harness.notify("notifications/initialized");
    const pong = await harness.request(2, "ping");
    expect(pong.result).toEqual({});
    expect(harness.strayMessages).toEqual([]);

    // 3. tools/list (all tools with readOnly + full MCP annotations)
    const listed = await harness.request(3, "tools/list");
    expect(listed.error).toBeUndefined();
    expect(listed.result.tools).toHaveLength(TOOLS.length);
    for (const expected of TOOLS) {
      const found = listed.result.tools.find((t: { name: string }) => t.name === expected.name);
      expect(found).toMatchObject({
        name: expected.name,
        readOnly: expected.readOnly,
        annotations: expected.annotations,
      });
    }

    // 4. tools/call -> list_frames
    const framesResp = await harness.request(4, "tools/call", { name: "list_frames", arguments: {} });
    expect(framesResp.result.isError).toBeUndefined();
    expect(framesResp.result.structuredContent.frames.map((f: { id: string }) => f.id)).toEqual([
      "demo-hero",
      "demo-pricing",
      "demo-mobile",
    ]);
    const pricingRev = framesResp.result.structuredContent.frames.find((f: { id: string }) => f.id === "demo-pricing").rev;

    // 5. tools/call -> patch_layers (validates createdIds, dropped[], summary, rev, and conflict on stale rev)
    const patchResp = await harness.request(5, "tools/call", {
      name: "patch_layers",
      arguments: {
        expectedRev: pricingRev,
        label: "Add badge",
        ops: [
          {
            op: "insert",
            parentId: "demo-pricing",
            node: { html: '<div onclick="evil()" style="padding:8px">Annual save 20%<script>alert(1)</script></div>' },
          },
        ],
      },
    });
    expect(patchResp.result.isError).toBeUndefined();
    const patched = patchResp.result.structuredContent;
    expect(patched.applied).toBe(1);
    expect(patched.createdIds).toHaveLength(1);
    expect(patched.createdIds).toEqual(patched.created);
    expect(patched.dropped.length).toBeGreaterThanOrEqual(2);
    expect(patched.rev).toEqual({ "demo-pricing": pricingRev + 1 });
    expect(patched.summary).toContain("Applied 1 op");

    const stalePatch = await harness.request(6, "tools/call", {
      name: "patch_layers",
      arguments: { expectedRev: pricingRev, ops: [{ op: "rename", nodeId: "demo-pricing", name: "Stale" }] },
    });
    expect(stalePatch.result.isError).toBe(true);
    expect(JSON.parse(stalePatch.result.content[0].text)).toMatchObject({ error: "conflict" });

    // 6. tools/call -> read_code (react + html)
    const reactCode = await harness.request(7, "tools/call", {
      name: "read_code",
      arguments: { id: "demo-pricing", format: "react" },
    });
    expect(reactCode.result.isError).toBeUndefined();
    expect(reactCode.result.structuredContent.code).toContain("export function PricingCard()");
    expect(reactCode.result.structuredContent.code).toContain("Annual save 20%");

    const htmlCode = await harness.request(8, "tools/call", {
      name: "read_code",
      arguments: { id: patched.createdIds[0], format: "html" },
    });
    expect(htmlCode.result.isError).toBeUndefined();
    expect(htmlCode.result.structuredContent.code).toContain("Annual save 20%");
    expect(htmlCode.result.structuredContent.code).not.toContain("<script");

    // 7. tools/call -> comments (add, reply, list, resolve)
    const addComment = await harness.request(9, "tools/call", {
      name: "comments",
      arguments: { action: "add", id: patched.createdIds[0], body: "Verify annual discount copy", author: "QA" },
    });
    expect(addComment.result.isError).toBeUndefined();
    const commentId = addComment.result.structuredContent.comment.id;

    const replyComment = await harness.request(10, "tools/call", {
      name: "comments",
      arguments: { action: "reply", commentId, body: "Confirmed 20%", author: "Design" },
    });
    expect(replyComment.result.structuredContent.comment.messages).toHaveLength(2);

    const resolveComment = await harness.request(11, "tools/call", {
      name: "comments",
      arguments: { action: "resolve", commentId },
    });
    expect(resolveComment.result.structuredContent.comment.resolved).toBe(true);

    const openList = await harness.request(12, "tools/call", { name: "comments", arguments: { action: "list" } });
    expect(openList.result.structuredContent.comments).toEqual([]);

    const allList = await harness.request(13, "tools/call", {
      name: "comments",
      arguments: { action: "list", includeResolved: true },
    });
    expect(allList.result.structuredContent.comments).toHaveLength(1);

    // 8. Dual McpHost (stdio fileHost) parity for new tools: read_guide, patch_tokens, list_tokens, import_html, read_styles, measure_layers, list_fonts, patch_pages
    const guide = await harness.request(14, "tools/call", { name: "read_guide", arguments: { topic: "canvas-instructions" } });
    expect(guide.result.isError).toBeUndefined();
    expect(guide.result.structuredContent.content).toContain("GOAT Canvas");

    const tokPatch = await harness.request(15, "tools/call", {
      name: "patch_tokens",
      arguments: { ops: [{ op: "upsert", name: "primary", kind: "Color", value: "#0b6b45" }] },
    });
    expect(tokPatch.result.isError).toBeUndefined();
    expect(tokPatch.result.structuredContent.tokens["color-primary"]).toBe("#0b6b45");

    const tokList = await harness.request(16, "tools/call", { name: "list_tokens", arguments: { format: "tailwind" } });
    expect(tokList.result.structuredContent.css).toContain("--color-primary: #0b6b45;");

    const imported = await harness.request(17, "tools/call", {
      name: "import_html",
      arguments: { parentId: "demo-mobile", html: '<div class="p-4 bg-(--color-primary) text-white">Stdio TW</div>' },
    });
    expect(imported.result.isError).toBeUndefined();
    const importedId = imported.result.structuredContent.createdIds[0] as string;

    const styles = await harness.request(18, "tools/call", { name: "read_styles", arguments: { ids: [importedId] } });
    expect(styles.result.structuredContent.styles[importedId]["background-color"]).toBe("#0b6b45");

    const measured = await harness.request(19, "tools/call", { name: "measure_layers", arguments: { ids: [importedId] } });
    expect(measured.result.structuredContent.nodes[0]).toMatchObject({ id: importedId, measured: false, textContent: "Stdio TW" });

    const fonts = await harness.request(20, "tools/call", { name: "list_fonts", arguments: { familyNames: ["sans-serif", "MissingFontXYZ"] } });
    expect(fonts.result.structuredContent.missing).toContain("MissingFontXYZ");

    const pageCreated = await harness.request(21, "tools/call", { name: "patch_pages", arguments: { ops: [{ op: "create", name: "Stdio Page 2" }] } });
    expect(pageCreated.result.isError).toBeUndefined();
    expect(pageCreated.result.structuredContent.pages).toHaveLength(2);

    expect(harness.stderr).toEqual([]);
  });
});
