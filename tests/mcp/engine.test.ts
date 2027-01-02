import { describe, expect, it, vi } from "vitest";
import { createDemoDoc } from "../../src/core/seed.ts";
import { openBridge } from "../../src/mcp/bridge.ts";
import { callForMcp, createEngine, type McpEngine, type McpHost } from "../../src/mcp/engine.ts";
import { TOOLS } from "../../src/mcp/schemas.ts";
import { Editor } from "../../src/state/editor.ts";

function openEditor() {
  const editor = new Editor(createDemoDoc());
  const pulses: string[][] = [];
  editor.onPulse = (ids) => pulses.push([...ids]);
  const host: McpHost = {
    live: true, getDoc: () => editor.state.doc, getPageId: () => editor.state.pageId, getSelection: () => editor.state.selection,
    commit: (result, label) => editor.commitPatch(result, label, "agent"),
    comment: (anchor, author, body) => editor.comment(anchor, author, body, "agent"),
    reply: (id, author, body) => editor.reply(id, author, body, "agent"),
    resolve: (id, resolved) => editor.resolve(id, resolved, "agent"),
    screenshot: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2 }),
    working: null,
    picture: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2, scale: 1 }),
  };
  return { editor, pulses, engine: createEngine(host) };
}
const call = async (engine: McpEngine, name: string, args?: unknown) => (await engine.call(name, args)) as any;
const failure = (engine: McpEngine, name: string, args?: unknown) => engine.call(name, args).then(() => null, (error) => error);

describe("canvas tools", () => {
  it("guards all affected artboards before publishing linked edits", async () => {
    const { editor, engine, pulses } = openEditor();
    const { id } = (await call(engine, "find_layers", { query: "Choose Team", tag: "button" })).layers[0];
    const mark = { nodeId: id, expectedRev: 1 };
    expect((await call(engine, "create_component", mark)).rev).toEqual({ "demo-pricing": 2 });
    const dest = { nodeId: id, parentId: "demo-mobile" };
    const current = { "demo-pricing": 2, "demo-mobile": 1 };
    await expect(engine.call("instantiate_component", { ...dest, expectedRev: 1 })).rejects.toMatchObject({ code: "invalid_args" });
    const { created, rev } = await call(engine, "instantiate_component", { ...dest, expectedRev: current, index: 0 });
    expect(rev).toEqual({ "demo-mobile": 2 });
    expect(editor.state.doc.nodes["demo-mobile"]!.children[0]).toBe(created[0]);
    const saved = editor.state;
    const ops = [{ op: "update_text", nodeId: id, text: "Select this plan" }];
    for (const expectedRev of [2, { "demo-pricing": 2 }, current]) {
      expect(await failure(engine, "patch_layers", { ops, expectedRev })).toMatchObject({ code: expectedRev === current ? "conflict" : "invalid_args" });
      expect(editor.state).toBe(saved);
    }
    expect(pulses).toHaveLength(2);
    const answer = await call(engine, "patch_layers", { ops, expectedRev: { "demo-pricing": 2, "demo-mobile": 2 } });
    expect(answer.rev).toEqual({ "demo-pricing": 3, "demo-mobile": 3 });
    const linked = await call(engine, "read_layers", { id: created[0] });
    expect(linked.layer).toMatchObject({ instanceOf: id, text: "Select this plan" });
    editor.undo();
    expect(editor.state.doc.nodes[created[0]]!.text).toBe("Choose Team");
    expect(editor.state.doc.nodes[id]!.text).toBe("Choose Team");
  });

  it("checks link operations and component arguments before changing a layer", async () => {
    const { editor, engine } = openEditor();
    const before = editor.state.doc;
    const nodeId = "demo-hero";
    expect(await failure(engine, "create_component", { nodeId, extra: "invalid" })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "instantiate_component", { nodeId })).toMatchObject({ code: "invalid_args" });
    const link = { op: "set_link", nodeId };
    for (const fields of [{}, { linkToArtboardId: 5 }, { linkToArtboardId: "demo-mobile", transition: "zoom" }]) {
      expect(await failure(engine, "patch_layers", { ops: [{ ...link, ...fields }] })).toMatchObject({ code: "invalid_args" });
    }
    const edit = (linkToArtboardId: string | null) => call(engine, "patch_layers", { ops: [{ ...link, linkToArtboardId, transition: "slide" }] });
    await expect(edit("missing")).rejects.toThrow();
    expect(editor.state.doc).toBe(before);
    await edit("demo-mobile");
    expect((await call(engine, "read_layers", { id: nodeId })).layer).toMatchObject({ linkToArtboardId: "demo-mobile", transition: "slide" });
    await edit(null);
    expect(editor.state.doc.nodes[nodeId]).not.toHaveProperty("linkToArtboardId");
    expect(editor.state.doc.nodes[nodeId]).not.toHaveProperty("transition");
  });
  it("reads artboards, layers, search results, the selection and code", async () => {
    const { editor, engine } = openEditor();
    const { frames } = await call(engine, "app.goat_canvas.list_frames");
    expect(frames.map((frame: { name: string }) => frame.name)).toEqual(["SaaS hero", "Pricing card", "Mobile review"]);
    const { layers } = await call(engine, "find_layers", { query: "choose team", tag: "button" });
    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({ text: "Choose Team", frameId: "demo-pricing", path: "Pricing card / Card" });
    const read = await call(engine, "read_layers", { id: "demo-pricing", depth: 1 });
    expect(read.layer.children[1]).toMatchObject({ name: "Card", childCount: 4 });
    expect((await call(engine, "read_layers", { id: layers[0].id, format: "html" })).html).toMatch(/^<button type="button" style="/);
    editor.select([layers[0].id]);
    expect((await call(engine, "read_selection")).selection).toEqual([expect.objectContaining({ id: layers[0].id, kind: "layer", frameName: "Pricing card" })]);
    expect((await call(engine, "read_code", { id: "demo-mobile" })).code).toContain("export function MobileReview()");
    expect(await call(engine, "screenshot", { id: "demo-mobile", scale: 2 })).toMatchObject({ mimeType: "image/png", width: 2, scale: 2 });
    expect(await call(engine, "screenshot", { id: "demo-mobile", scale: 3 })).toMatchObject({ mimeType: "image/png", width: 2, scale: 3 });
  });

  it("patches atomically, points out the change, and undoes it in one step", async () => {
    const { editor, pulses, engine } = openEditor();
    const rev = editor.state.doc.frames["demo-pricing"]!.rev;
    const id = Object.values(editor.state.doc.nodes).find((node) => node.text === "Choose Team")!.id;
    const answer = await call(engine, "patch_layers", { expectedRev: rev, ops: [{ op: "update_text", nodeId: id, text: "Pick Team" }, { op: "insert", parentId: "demo-pricing", node: { html: '<p onclick="x()">Hi<script>1</script></p>' } }] });
    expect(answer.rev).toEqual({ "demo-pricing": rev + 1 });
    expect(answer.dropped).toHaveLength(2);
    expect(answer.created).toHaveLength(1);
    expect(answer.createdIds).toEqual(answer.created);
    expect(answer.summary).toContain("Applied 2 ops");
    expect(pulses).toEqual([answer.changed]);
    expect(editor.state.history.past).toHaveLength(1);
    editor.undo();
    expect(editor.state.doc.nodes[id]!.text).toBe("Choose Team");
  });

  it("applies nothing for a stale rev, an ambiguous rev or a bad op, and says why", async () => {
    const { editor, engine } = openEditor();
    const before = editor.state.doc;
    const rename = (nodeId: string) => ({ op: "rename", nodeId, name: "X" });
    expect(await failure(engine, "patch_layers", { expectedRev: 99, ops: [rename("demo-hero")] })).toMatchObject({ code: "conflict", details: { currentRev: { "demo-hero": 1 } } });
    expect(await failure(engine, "patch_layers", { expectedRev: 1, ops: [rename("demo-hero"), rename("demo-mobile")] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "patch_layers", { expectedRev: { "demo-hero": 1, "demo-mobile": 7 }, ops: [rename("demo-hero"), rename("demo-mobile")] })).toMatchObject({ code: "conflict", details: { currentRev: { "demo-mobile": 1 } } });
    expect(await failure(engine, "patch_layers", { expectedRev: { "demo-hero": 1 }, ops: [rename("demo-hero"), rename("demo-mobile")] })).toMatchObject({ code: "invalid_args", details: { missing: ["demo-mobile"] } });
    expect(await failure(engine, "comments", { action: "resolve", commentId: "constructor" })).toMatchObject({ code: "not_found" });
    expect(await failure(engine, "patch_layers", { ops: [rename("demo-hero"), { op: "delete", nodeId: "nope" }] })).toMatchObject({ code: "not_found", details: { opIndex: 1 } });
    expect(await failure(engine, "patch_layers", { op: [] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "patch_layers", { ops: [] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "patch_layers", { ops: [{ op: "rename", nodeId: "demo-hero" }] })).toMatchObject({ code: "invalid_args", details: { opIndex: 0, field: "name" } });
    expect(await failure(engine, "patch_layers", { expectedRev: -1, ops: [rename("demo-hero")] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "read_layers", { id: "nope" })).toMatchObject({ code: "not_found" });
    expect(await failure(engine, "screenshot", { id: "demo-hero", scale: 4 })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "nope")).toMatchObject({ code: "unknown_tool" });
    expect(editor.state.doc).toBe(before);
    expect(await callForMcp(engine, "read_layers", { id: "nope" })).toMatchObject({ isError: true });
    await call(engine, "patch_layers", { expectedRev: { "demo-hero": 1, "demo-mobile": 1 }, ops: [rename("demo-hero"), rename("demo-mobile")] });
  });

  it("runs a comment thread from pin to resolved", async () => {
    const { engine } = openEditor();
    const { comment } = await call(engine, "comments", { action: "add", id: "demo-hero", body: "Tighten this", author: "Claude" });
    await call(engine, "comments", { action: "reply", commentId: comment.id, body: "Done" });
    expect((await call(engine, "comments")).comments[0].messages.map((item: { author: string }) => item.author)).toEqual(["Claude", "Agent"]);
    await call(engine, "comments", { action: "resolve", commentId: comment.id });
    expect((await call(engine, "comments")).comments).toEqual([]);
    expect((await call(engine, "comments", { includeResolved: true })).comments[0].resolved).toBe(true);
  });
});

describe("the bridge", () => {
  function fakeWindow(goat?: GoatBridge) {
    const listeners = new Set<(event: MessageEvent) => void>();
    const parent = { postMessage: vi.fn() };
    const self = {
      goat, parent, location: { origin: "https://canvas.example" }, postMessage: vi.fn(),
      addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
    };
    const send = async (source: unknown, origin: string, data: unknown) => {
      for (const listener of listeners) listener({ source, origin, data } as MessageEvent);
      await new Promise((resolve) => setTimeout(resolve));
    };
    return { self: self as unknown as Window & typeof self, parent, listeners, send };
  }

  it("registers every tool with window.goat.tools.handle, relays calls and errors, and cleans up", async () => {
    const { editor, pulses, engine } = openEditor();
    const handlers = new Map<string, (args: unknown) => unknown>();
    const { self } = fakeWindow({ tools: { handle: (name, fn) => {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    } } });
    const close = openBridge(engine, self);
    expect([...handlers.keys()]).toEqual(TOOLS.map((tool) => tool.name));
    await handlers.get("patch_layers")!({ ops: [{ op: "rename", nodeId: "demo-hero", name: "By an agent" }] });
    expect(editor.state.doc.nodes["demo-hero"]!.name).toBe("By an agent");
    expect(pulses).toEqual([["demo-hero"]]);
    await expect(handlers.get("patch_layers")!({ expectedRev: 1, ops: [{ op: "delete", nodeId: "demo-hero" }] })).rejects.toMatchObject({
      error: "conflict",
      code: "conflict",
      message: expect.stringContaining('"demo-hero":2'),
      details: { currentRev: { "demo-hero": 2 } },
    });
    expect(await self.__GOAT_APP_MCP__!.call("list_frames")).toBeDefined();
    close();
    expect(handlers.size).toBe(0);
    expect(self.__GOAT_APP_MCP__).toBeUndefined();
  });

  it("answers JSON-RPC from its own window and from GOAT, and ignores every other page", async () => {
    const { engine } = openEditor();
    const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const plain = fakeWindow();
    openBridge(engine, plain.self);
    await plain.send(plain.parent, "https://evil.example", request);
    await plain.send({ postMessage: vi.fn() }, "https://canvas.example", request);
    expect(plain.parent.postMessage).not.toHaveBeenCalled();
    await plain.send(plain.self, "https://canvas.example", request);
    expect(plain.self.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 1, result: { tools: TOOLS.map((tool) => ({ name: tool.name, description: tool.description, readOnly: tool.readOnly, annotations: { ...tool.annotations }, inputSchema: tool.inputSchema })) } }), "https://canvas.example");
    const goat = fakeWindow({});
    openBridge(engine, goat.self);
    await goat.send(goat.parent, "goat2://app", { jsonrpc: "2.0", id: "a", method: "tools/call", params: { name: "list_frames" } });
    expect(goat.parent.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: "a", result: expect.objectContaining({ structuredContent: expect.any(Object) }) }), "goat2://app");
  });
});
