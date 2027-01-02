import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import manifest from "../../goat-app.json" with { type: "json" };
import level2 from "../../examples/openpeach-level2/goat-app.json" with { type: "json" };
import { TOOLS } from "../../src/mcp/schemas.ts";

let folder = "";
const clients: Client[] = [];
async function connect(...args: string[]): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["mcp-server/index.ts", ...args], stderr: "pipe" }));
  clients.push(client);
  return client;
}
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[]; structuredContent: any };

it("describes every tool in the README and in the contract", async () => {
  const [readme, contract] = await Promise.all(["README.md", "docs/M0-CONTRACTS.md"].map((path) => readFile(path, "utf8")));
  for (const { name } of TOOLS) expect([name, readme!.includes(`| \`${name}\` |`), contract!.includes(`\`${name}\``)]).toEqual([name, true, true]);
});

describe("the stdio server, driven by the official MCP client", () => {
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "goat-canvas-test-"));
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    await rm(folder, { recursive: true, force: true });
  });

  it("lists the tools, edits a document file and finds the edit again after a restart", async () => {
    const path = join(folder, "design.json");
    const one = await connect("--doc", path, "--demo");
    expect((await one.listTools()).tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    const { created, rev } = (await call(one, "patch_layers", { expectedRev: 1, ops: [{ op: "insert", parentId: "demo-pricing", node: { html: "<p>Billed yearly</p>" } }] })).structuredContent;
    expect(rev).toEqual({ "demo-pricing": 2 });
    const stale = await call(one, "patch_layers", { expectedRev: 1, ops: [{ op: "delete", nodeId: "demo-pricing" }] });
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.content[0]!.text)).toMatchObject({ error: "conflict", currentRev: { "demo-pricing": 2 } });
    expect((await call(one, "read_selection")).structuredContent).toMatchObject({ live: false, selection: [] });
    await call(one, "comments", { action: "add", id: created[0], body: "Check the price" });
    const two = await connect("--doc", path);
    expect((await call(two, "find_layers", { query: "billed yearly" })).structuredContent.layers[0].id).toBe(created[0]);
    expect((await call(two, "comments")).structuredContent.comments).toHaveLength(1);
  });

  it("serializes linked component writes and preserves overrides across stdio restarts", async () => {
    const path = join(folder, "linked.json");
    const one = await connect("--doc", path, "--demo");
    const two = await connect("--doc", path);
    const nodeId = "demo-pricing";
    const made = await call(one, "create_component", { nodeId, expectedRev: 1 });
    expect(made.isError).toBeUndefined();
    expect(made.structuredContent.rev).toEqual({ [nodeId]: 2 });
    const copy = await call(two, "instantiate_component", { nodeId, parentId: "page-1", expectedRev: 2 });
    expect(copy.isError).toBeUndefined();
    const [id] = copy.structuredContent.createdIds;
    const { layer } = (await call(one, "read_layers", { id })).structuredContent;
    expect(layer.instanceOf).toBe(nodeId);
    const title = layer.children[0];
    expect(title.sourceId).toBeTruthy();
    const local = await call(one, "patch_layers", { ops: [{ op: "toggle", nodeId: title.id, hidden: true }] });
    expect(local.isError).toBeUndefined();
    const before = await readFile(path, "utf8");
    const stale = await call(two, "patch_layers", { ops: [{ op: "delete", nodeId }], expectedRev: { [nodeId]: 2, [id]: 1 } });
    expect(JSON.parse(stale.content[0]!.text)).toMatchObject({ error: "conflict", currentRev: { [id]: 2 } });
    expect(await readFile(path, "utf8")).toBe(before);
    const restart = await connect("--doc", path);
    const restored = await call(restart, "read_layers", { id: title.id });
    expect(restored.structuredContent.layer).toMatchObject({ hidden: true, sourceId: title.sourceId, overrides: ["hidden"] });
    expect((await call(restart, "read_layers", { id: nodeId })).structuredContent.layer.component).toBe(true);
  });

  it("lets two servers work on one file without losing either's edit", async () => {
    const path = join(folder, "shared.json");
    const one = await connect("--doc", path, "--demo");
    const two = await connect("--doc", path);
    const rename = (nodeId: string, name: string, expectedRev: number) => ({ expectedRev, ops: [{ op: "rename", nodeId, name }] });
    expect((await call(one, "patch_layers", rename("demo-hero", "One", 1))).isError).toBeUndefined();
    expect((await call(two, "patch_layers", rename("demo-hero", "Two", 1))).isError).toBe(true);
    await Promise.all([call(one, "patch_layers", rename("demo-mobile", "By one", 1)), call(two, "patch_layers", rename("demo-pricing", "By two", 1))]);
    const names = (await call(one, "list_frames")).structuredContent.frames.map((frame: { name: string }) => frame.name);
    expect(names).toEqual(["One", "By two", "By one"]);
  });

  it("refuses a damaged file instead of replacing it", async () => {
    const path = join(folder, "broken.json");
    await writeFile(path, "{oops");
    await expect(connect("--doc", path)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("{oops");
  });
});

describe("manifests", () => {
  it("describe exactly the tools that exist, within the limits of the contract", () => {
    expect(manifest.mcp.tools).toEqual(TOOLS.map(({ name, description, readOnly, annotations, inputSchema }) => ({ name, description, readOnly, annotations, inputSchema })));
    for (const app of [manifest, level2]) {
      expect(app).toMatchObject({ schemaVersion: 1, mcp: { namespace: `app.${app.slug}` } });
      expect(app.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(app.slug).toMatch(/^[a-z0-9_]+$/);
      expect(app.ui.slots).toContain(app.ui.defaultSlot);
      expect(Object.keys(app.permissions).sort()).toEqual(["bots", "composerChip", "externalAcp", "localAgent", "network", "storage"]);
    }
    expect(manifest).toMatchObject({ level: 1, minGoatVersion: "0.1.5", runtime: { entry: "dist/index.html", bundleMaxBytes: 33554432, wasm: false } });
    expect(level2).toMatchObject({ level: 2, runtime: { sidecar: { command: expect.stringMatching(/^[\w.-]+$/), args: expect.any(Array), idleTimeoutSecs: expect.any(Number) } } });
  });
});
