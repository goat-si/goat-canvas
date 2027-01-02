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

  it("keep their place, their link and their component, not only their looks", async () => {
    const { call, fail, id, doc } = await setup();
    const [card, plan] = [id("Card"), id("Plan")];
    const { created: [copy] } = await call("patch_layers", { ops: [{ op: "create_component", nodeId: plan }, { op: "instantiate_component", nodeId: plan, parentId: "demo-mobile" }] });
    await call("patch_layers", { ops: [{ op: "toggle", nodeIds: [copy, "demo-pricing"], locked: true }, { op: "insert", parentId: "demo-mobile", node: { tag: "p", text: "Last" } }] });
    const before = doc();
    const held = (locked: string) => ({ code: "layer_locked", details: { locked: [locked] } });
    for (const [op, locked] of [
      [{ op: "move", nodeId: copy, parentId: "demo-mobile", index: 0 }, copy], [{ op: "move", nodeId: "demo-pricing", parentId: "page-1", index: 0 }, "demo-pricing"], [{ op: "set_link", nodeId: copy, linkToArtboardId: "demo-hero" }, copy],
      [{ op: "set_link", nodeId: card, linkToArtboardId: "demo-hero" }, "demo-pricing"], [{ op: "detach_instance", nodeId: copy }, copy], [{ op: "rename", nodeId: doc().nodes[copy]!.children[0], name: "Other" }, copy],
    ] as const) expect(await fail("patch_layers", { ops: [op] }), JSON.stringify(op)).toMatchObject(held(locked));
    expect(doc()).toBe(before);
    // Others may come and go beside it. A move that changes nothing is none.
    await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-mobile", index: 0, node: { tag: "p", text: "First" } }, { op: "move", nodeId: "demo-hero", parentId: "page-1", index: 0 }] });
    const at = doc().nodes["demo-mobile"]!.children.indexOf(copy);
    await call("patch_layers", { ops: [{ op: "move", nodeId: copy, parentId: "demo-mobile", index: at }] });
    // A link ends with its target, whoever holds the layer.
    await call("patch_layers", { ops: [{ op: "set_link", nodeId: copy, linkToArtboardId: "demo-hero" }], overrideLocked: true });
    await call("patch_layers", { ops: [{ op: "delete", nodeId: "demo-hero" }] });
    expect(doc().nodes[copy]!.linkToArtboardId).toBeUndefined();
  });

  it("are open only if a toggle has really unlocked them, by whatever name", async () => {
    const { call, fail, id, doc } = await setup();
    const card = id("Card");
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: card, locked: true }] });
    // Here the copy is unlocked, and not the card.
    const gap = { op: "update_style", nodeId: card, styles: { gap: 3 } };
    expect(await fail("patch_layers", { ops: [{ op: "duplicate", nodeId: card, locked: false }, gap] })).toMatchObject({ code: "layer_locked", details: { locked: [card] } });
    const { created: [copy] } = await call("patch_layers", { ops: [{ op: "duplicate", nodeId: card, locked: false, name: "Free" }] });
    expect([doc().nodes[copy]!.locked, doc().nodes[card]!.locked]).toEqual([undefined, true]);
    await call("patch_layers", { ops: [{ op: "update", nodeId: card, locked: false, styles: { gap: 3 } }, { op: "toggle", nodeId: card, locked: true }] });
    expect(doc().nodes[card]).toMatchObject({ locked: true, styles: { gap: "3px" } });
    await call("patch_layers", { ops: [{ op: "rename", nodeId: copy, name: "Free 2", as: "c" }, { op: "toggle", nodeId: "@c", locked: true }] });
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: copy, locked: false, as: "c" }, { op: "update_style", nodeId: "@c", styles: { gap: 4 } }] });
    expect(doc().nodes[copy]!.styles.gap).toBe("4px");
  });

  it("open in the instances with the component, but not where an instance has a lock of its own", async () => {
    const { call, fail, id, doc } = await setup();
    const plan = id("Plan");
    const { created: [one, two] } = await call("patch_layers", { ops: [{ op: "create_component", nodeId: plan }, { op: "instantiate_component", nodeId: plan, parentId: "demo-mobile" }, { op: "instantiate_component", nodeId: plan, parentId: "demo-mobile" }] });
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: plan, locked: true }] });
    expect([one, two].map((copy) => doc().nodes[copy]!.locked)).toEqual([true, true]);
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: plan, locked: false }, { op: "update_style", nodeId: plan, styles: { gap: 5 } }, { op: "toggle", nodeId: plan, locked: true }] });
    expect([plan, one, two].map((layer) => [doc().nodes[layer]!.styles.gap, doc().nodes[layer]!.locked])).toEqual([["5px", true], ["5px", true], ["5px", true]]);
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: plan, locked: false }, { op: "toggle", nodeId: two, locked: true }] });
    expect(await fail("patch_layers", { ops: [{ op: "update_style", nodeId: plan, styles: { gap: 6 } }] })).toMatchObject({ code: "layer_locked", details: { locked: [two] } });
  });

  it("keep their tokens, whose names and values may change", async () => {
    const { call, fail, id, doc } = await setup();
    const card = id("Card");
    await call("patch_tokens", { ops: [{ op: "upsert", name: "color-a", value: "#111111" }, { op: "upsert", name: "color-b", value: "#222222" }, { op: "upsert", name: "color-same", value: "#111111" }] });
    await call("patch_layers", { ops: [{ op: "update", nodeId: card, styles: { color: "$color-a" }, locked: true }] });
    const before = doc();
    const error = await fail("patch_tokens", { ops: [{ op: "delete", name: "color-a", replaceWith: "color-b" }] });
    expect(error).toMatchObject({ code: "layer_locked", details: { path: "patch_tokens.ops", locked: [card], hint: expect.stringContaining("overrideLocked: true") } });
    expect(error.details.hint).not.toContain("toggle");
    expect(doc()).toBe(before);
    await call("patch_tokens", { ops: [{ op: "rename", from: "color-a", to: "color-main" }, { op: "upsert", name: "color-main", value: "#333333" }] });
    expect(doc().nodes[card]!.styles.color).toBe("$color-main");
    await call("patch_tokens", { ops: [{ op: "upsert", name: "color-same", value: "#333333" }] });
    // A word that looks like a token is only a word.
    const { created: [drawing] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-hero", node: { html: '<svg viewBox="0 0 8 8" aria-label="Costs $color-b"><path d="M0 1h8" stroke="$color-b"/></svg>' } }] });
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: drawing, locked: true }] });
    await call("patch_tokens", { ops: [{ op: "rename", from: "color-b", to: "color-c" }, { op: "upsert", name: "color-c", value: "#444444" }] });
    expect(doc().nodes[doc().nodes[drawing]!.children[0]!]!.attrs.stroke).toBe("$color-c");
    await call("patch_tokens", { ops: [{ op: "rename", from: "color-c", to: "color-b" }] });
    await call("patch_tokens", { ops: [{ op: "delete", name: "color-main", replaceWith: "color-same" }] });
    expect(doc().nodes[card]!.styles.color).toBe("$color-same");
    await call("patch_tokens", { ops: [{ op: "delete", name: "color-same", replaceWith: "color-b" }], overrideLocked: true });
    expect(doc().nodes[card]!.styles.color).toBe("$color-b");
  });

  it("do not change places with each other, and may be named in a move that leaves them where they are", async () => {
    const { call, fail, doc } = await setup();
    const { created: [list] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-hero", node: { html: "<section><p>A</p><p>L</p><p>B</p><p>M</p></section>" } }] });
    const [a, l, b, m] = doc().nodes[list]!.children as [string, string, string, string];
    await call("patch_layers", { ops: [{ op: "toggle", nodeIds: [l, m], locked: true }] });
    const order = (ids: string[]) => ({ ops: [{ op: "replace", nodeId: list, node: { html: `<section>${ids.map((id) => `<use-layer id="${id}"/>`).join("")}</section>` } }] });
    expect(await fail("patch_layers", order([a, m, b, l]))).toMatchObject({ code: "layer_locked", details: { locked: [l, m] } });
    await call("patch_layers", order([l, a, b, m]));
    const first = { op: "insert", parentId: list, index: 0, node: { tag: "p", text: "New" } };
    await call("patch_layers", { ops: [first, { op: "move", nodeId: l, parentId: list, index: 1 }] });
    expect(doc().nodes[list]!.children.slice(1)).toEqual([l, a, b, m]);
    expect(await fail("patch_layers", { ops: [first, { op: "move", nodeId: l, parentId: list, index: 3 }] })).toMatchObject({ code: "layer_locked", details: { locked: [l] } });
  });

  it("cost no time by the square of their number", async () => {
    const { call, doc } = await setup();
    const { created: [list] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-hero", node: { tag: "div", children: Array.from({ length: 3000 }, (_, i) => ({ tag: "p", text: `${i}`, locked: true })) } }] });
    expect(Object.values(doc().nodes).filter((node) => node.locked)).toHaveLength(3000);
    // The best of three, so that a busy machine does not count.
    const times: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const start = performance.now();
      await call("patch_layers", { ops: [{ op: "insert", parentId: list, index: 0, node: { tag: "p", text: "New" } }] });
      times.push(performance.now() - start);
    }
    expect(Math.min(...times)).toBeLessThan(600);
  });

  it("are named with a way out that the tool really has", async () => {
    const { call, fail, id, doc } = await setup();
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: "demo-hero", locked: true }, { op: "toggle", nodeId: id("Card"), locked: true }] });
    for (const [tool, args] of [["arrange_layers", { nodeIds: ["demo-hero", "demo-pricing"], mode: "align-top" }], ["import_html", { parentId: "demo-hero", html: "<p>x</p>" }], ["create_component", { nodeId: id("Card") }]] as const) {
      const { code, details } = await fail(tool, args);
      expect([tool, code, details.path]).toEqual([tool, "layer_locked", tool]);
      expect(details.hint).toContain("with patch_layers and {op");
      expect(details.hint).not.toContain("overrideLocked");
    }
    // What has to be unlocked is the layer with the lock, and not the ones in it that were meant.
    const dot = (top: number) => `<i style="position:absolute;left:${top}px;top:${top}px;width:9px;height:9px"></i>`;
    const { created: [box] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-mobile", node: { html: `<div style="position:absolute;left:0;top:0;width:90px;height:90px">${dot(1)}${dot(20)}</div>` } }] });
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: box, locked: true }] });
    const arrange = { nodeIds: doc().nodes[box]!.children, mode: "align-left" };
    expect((await fail("arrange_layers", arrange)).details).toMatchObject({ locked: [box], total: 1 });
    await call("patch_layers", { ops: [{ op: "toggle", nodeId: box, locked: false }] });
    expect(await call("arrange_layers", arrange)).toMatchObject({ applied: 1 });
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
