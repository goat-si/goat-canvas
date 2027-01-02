import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFileHost } from "../../mcp-server/fileHost.ts";
import { deletePage } from "../../src/core/pages.ts";
import { createDemoDoc } from "../../src/core/seed.ts";
import { createEngine, type McpHost } from "../../src/mcp/engine.ts";
import { Editor } from "../../src/state/editor.ts";
import { WorkingMarks } from "../../src/state/working.ts";

async function setup(working: McpHost["working"] = null) {
  const host: McpHost = { ...(await openFileHost(null, true)), working };
  const engine = createEngine(host);
  const call = async (name: string, args: unknown = {}) => (await engine.call(name, args)) as any;
  const fail = (name: string, args: unknown = {}) => engine.call(name, args).then(() => { throw new Error("It worked"); }, (error) => error);
  const id = (name: string) => Object.values(host.getDoc().nodes).find((node) => node.name === name)!.id;
  return { host, call, fail, id, doc: () => host.getDoc() };
}

describe("locked layers", () => {
  it("are refused to agents, whatever way leads to them, and nothing of the batch is applied", async () => {
    const { call, fail, id, doc } = await setup();
    const [card, amount, plan] = [id("Card"), id("Amount"), id("Plan")];
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: card, locked: true }] });
    const before = doc();
    const free = { op: "rename", nodeId: "demo-hero", name: "Changed" };
    const edits: Record<string, unknown>[] = [
      { op: "update_text", nodeId: amount, text: "$99" }, { op: "update_style", nodeId: card, styles: { color: "#ff0000" } }, { op: "delete", nodeId: plan }, { op: "delete", nodeId: card }, { op: "delete", nodeId: "demo-pricing" },
      { op: "insert", parentId: plan, node: { tag: "p", text: "x" } }, { op: "move", nodeId: plan, parentId: "demo-mobile" }, { op: "move", nodeId: id("Lead"), parentId: card }, { op: "update_text", find: "$24", text: "$99" },
      { op: "update_style", find: { tag: "span", in: "demo-pricing" }, all: true, styles: { color: "#ff0000" } }, { op: "replace", nodeId: card, node: { html: "<div></div>" } },
    ];
    for (const op of edits) expect(await fail("patch_layers", { ops: [free, op] })).toMatchObject({ code: "layer_locked", details: { locked: [card], total: 1 } });
    expect(await fail("import_html", { parentId: card, html: "<p>x</p>" })).toMatchObject({ code: "layer_locked" });
    expect(doc()).toBe(before);
    // What is not locked can still be changed beside it, and its artboard can be moved.
    await call("patch_layers", { ops: [{ op: "update_text", nodeId: id("Pricing lead"), text: "Changed" }, { op: "update_style", nodeId: "demo-pricing", styles: { left: 40 } }] });
    expect(doc().nodes[amount]!.text).toBe("$24");
  });

  it("can be changed by whoever unlocks them in the same call, or says so", async () => {
    const { call, id, doc } = await setup();
    const [card, amount] = [id("Card"), id("Amount")];
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: card, locked: true }] });
    await call("patch_layers", { ops: [{ op: "toggle", find: "Card", locked: false }, { op: "update_text", nodeId: amount, text: "$30" }, { op: "toggle", nodeId: card, locked: true }] });
    expect([doc().nodes[amount]!.text, doc().nodes[card]!.locked]).toEqual(["$30", true]);
    await call("patch_layers", { ops: [{ op: "update_text", nodeId: amount, text: "$31" }], overrideLocked: true });
    expect([doc().nodes[amount]!.text, doc().nodes[card]!.locked]).toEqual(["$31", true]);
  });

  it("hold artboards and pages, copies of a component, but not the copy of a locked screen", async () => {
    const { call, fail, id, doc } = await setup();
    const plan = id("Plan");
    const { created: [copy] } = await call("patch_layers", { ops: [{ op: "create_component", nodeId: plan }, { op: "instantiate_component", nodeId: plan, parentId: "demo-mobile" }] });
    await call("patch_layers", { ops: [{ op: "toggle", nodeIds: ["demo-mobile"], locked: true }] });
    expect(await fail("patch_layers", { ops: [{ op: "update_style", nodeId: "demo-mobile", styles: { left: 5 } }] })).toMatchObject({ code: "layer_locked" });
    // The instance in the locked artboard would change with its master.
    expect(await fail("patch_layers", { ops: [{ op: "update_style", nodeId: plan, styles: { gap: 1 } }] })).toMatchObject({ code: "layer_locked", details: { locked: ["demo-mobile"] } });
    expect(doc().nodes[copy]!.instanceOf).toBe(plan);
    await call("patch_layers", { ops: [{ op: "duplicate", nodeId: "demo-mobile", as: "b" }, { op: "update_text", find: { name: "Release title", in: "@b" }, text: "Copy" }] });
    const { createdPageIds: [page] } = await call("patch_pages", { ops: [{ op: "create", name: "Other" }] });
    const remove = { ops: [{ op: "delete", pageId: "page-1", force: true }] };
    expect(await fail("patch_pages", remove)).toMatchObject({ code: "layer_locked" });
    await call("patch_pages", { ...remove, overrideLocked: true });
    expect(doc().pages.map((item) => item.id)).toEqual([page]);
  });

  it("do not hold a person", () => {
    const editor = new Editor(createDemoDoc());
    const card = Object.values(editor.state.doc.nodes).find((node) => node.name === "Card")!;
    editor.edit([{ op: "toggle", nodeId: card.id, locked: true }], "Lock");
    editor.edit([{ op: "update_style", nodeId: card.id, styles: { color: "#ff0000" } }], "Edit");
    expect(editor.state.doc.nodes[card.id]!.styles.color).toBe("#ff0000");
    const two = { ...editor.state.doc, pages: [...editor.state.doc.pages, { id: "page-2", name: "Two", frameIds: [] }] };
    expect(deletePage(two, "page-1").pages).toHaveLength(1);
  });
});

describe("marks of agents at work", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("come with each edit, keep what the agent said, and go out by themselves", async () => {
    const marks = new WorkingMarks();
    const changes = vi.fn();
    marks.onChange = changes;
    const { call, fail } = await setup(marks);
    const ids = () => marks.active().map((mark) => mark.id);
    await call("read_layers", { id: "demo-hero" });
    expect(ids()).toEqual([]);
    await call("patch_layers", { ops: [{ op: "rename", nodeId: "demo-hero", name: "Hero" }] });
    expect(ids()).toEqual(["demo-hero"]);
    expect(await call("mark_working", { nodeIds: ["demo-mobile"], label: "Drawing the error state", ttlMs: 40_000 })).toMatchObject({ active: [{ id: "demo-hero" }, { id: "demo-mobile", label: "Drawing the error state", msLeft: 40_000 }] });
    vi.advanceTimersByTime(29_000);
    await call("patch_layers", { ops: [{ op: "rename", nodeId: "demo-mobile", name: "Phone" }] });
    vi.advanceTimersByTime(1000);
    expect(marks.active()).toMatchObject([{ id: "demo-mobile", label: "Drawing the error state" }]);
    vi.advanceTimersByTime(29_000);
    expect(ids()).toEqual([]);
    expect(changes).toHaveBeenCalled();

    await call("mark_working", { nodeIds: ["demo-hero", "demo-pricing"] });
    expect((await call("clear_working", { nodeIds: ["demo-hero"] })).active).toMatchObject([{ id: "demo-pricing" }]);
    expect(await call("clear_working")).toEqual({ active: [] });
    expect(await fail("mark_working", { nodeIds: ["gone"] })).toMatchObject({ code: "not_found" });
    expect(await fail("mark_working", { nodeIds: ["demo-hero"], ttlMs: 90_000 })).toMatchObject({ code: "invalid_args" });
  });

  it("are empty where nobody looks on", async () => {
    const { call } = await setup();
    expect(await call("mark_working", { nodeIds: ["demo-hero"] })).toEqual({ active: [] });
    expect(await call("clear_working")).toEqual({ active: [] });
  });
});
