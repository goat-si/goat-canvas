import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import { treeProblems } from "../helpers.ts";
import { copiesIn, finish, layersIn, openPage, type Page, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const box = (id: string, parentId: string, index?: number): LayerPatchOp => ({ op: "insert", parentId, ...(index === undefined ? {} : { index }), node: { id, tag: "div" } });
const text = (nodeId: string, value: string): LayerPatchOp => ({ op: "update_text", nodeId, text: value });
const style = (nodeId: string, styles: Record<string, string | number>): LayerPatchOp => ({ op: "update_style", nodeId, styles });

/** Two people edit at the same moment. `theirs` is stored first. */
async function meet(theirs: readonly LayerPatchOp[], mine: readonly LayerPatchOp[]) {
  const cells = new MemoryCells();
  const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
  two.editor.edit(mine, "Mine");
  one.editor.edit(theirs, "Theirs");
  await finish(one.sync.flush());
  await finish(two.sync.flush());
  await vi.advanceTimersByTimeAsync(5000);
  const fresh = await openPage(cells, "fresh");
  const plain = ({ editor }: Page) => Object.fromEntries(Object.entries(editor.state.doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1)));
  for (const page of [one, two]) {
    expect(plain(page)).toEqual(plain(fresh));
    expect(treeProblems(page.editor.state.doc)).toEqual([]);
    expect(page.editor.state.status).toEqual({ state: "saved" });
  }
  return { cells, one, two, doc: fresh.editor.state.doc, copies: copiesIn(cells) };
}

describe("a person's unsaved edits and a newer stored version", () => {
  it.each<[string, LayerPatchOp[], LayerPatchOp[], (found: Awaited<ReturnType<typeof meet>>) => void]>([
    ["inserts in one list keep their places", [box("t", "row", 0), box("t-end", "row")], [box("m", "row", 1), box("m-end", "row")], ({ doc }) => expect(doc.nodes.row!.children).toEqual(["t", "a", "m", "b", "t-end", "m-end"])],
    ["an insert and a new order", [{ op: "move", nodeId: "b", parentId: "row", index: 0 }], [box("m", "row")], ({ doc }) => expect(doc.nodes.row!.children).toEqual(["b", "a", "m"])],
    ["different fields of one layer", [style("title", { color: "#ff0000" }), text("title", "Theirs")], [style("title", { opacity: "0.5" }), { op: "rename", nodeId: "title", name: "Mine" }], ({ doc }) => expect(doc.nodes.title).toMatchObject({ text: "Theirs", name: "Mine", styles: { color: "#ff0000", opacity: "0.5" } })],
    ["the same value twice", [style("title", { color: "#ff0000" })], [style("title", { color: "#ff0000" }), text("a", "Mine")], ({ doc }) => expect([doc.nodes.title!.styles.color, doc.nodes.a!.text]).toEqual(["#ff0000", "Mine"])],
    ["place and size of the artboard", [style("hero", { left: 50 })], [style("hero", { width: 900 }), text("a", "Mine")], ({ doc }) => expect([doc.frames.hero!.x, doc.frames.hero!.width]).toEqual([50, 900])],
    ["a delete and an edit elsewhere", [text("title", "Theirs")], [{ op: "delete", nodeId: "row" }], ({ doc }) => expect([doc.nodes.row, doc.nodes.title!.text]).toEqual([undefined, "Theirs"])],
    ["a delete there and an edit elsewhere", [{ op: "delete", nodeId: "row" }], [text("title", "Mine")], ({ doc }) => expect([doc.nodes.row, doc.nodes.a, doc.nodes.title!.text]).toEqual([undefined, undefined, "Mine"])],
    ["a deleted layer comes back with what was put into it", [box("t", "row")], [{ op: "delete", nodeId: "row" }], ({ doc }) => expect([doc.nodes.row!.children, doc.nodes.t!.parentId]).toEqual([["t"], "row"])],
    ["a layer moved to another artboard and an edit of it", [text("title", "Theirs")], [{ op: "move", nodeId: "title", parentId: "side" }], ({ doc }) => expect(doc.nodes.title).toMatchObject({ parentId: "side", text: "Theirs" })],
    ["a layer moved into an artboard that changed", [box("t", "side")], [{ op: "move", nodeId: "title", parentId: "side" }], ({ doc }) => expect([...doc.nodes.side!.children].sort()).toEqual(["t", "title"])],
  ])("go together without a copy: %s", async (_name, theirs, mine, check) => {
    const found = await meet(theirs, mine);
    check(found);
    expect(found.copies).toEqual([]);
    expect(found.two.editor.state.conflicts).toEqual([]);
  });

  it.each<[string, LayerPatchOp[], LayerPatchOp[], (found: Awaited<ReturnType<typeof meet>>) => void]>([
    ["the same text", [text("title", "Theirs")], [text("title", "Mine"), box("m", "row")], ({ doc }) => expect(doc.nodes.title!.text).toBe("Theirs")],
    ["an edit of a deleted layer", [{ op: "delete", nodeId: "row" }], [text("a", "Mine")], ({ doc }) => expect(doc.nodes.a).toBeUndefined()],
    ["an insert into a deleted layer", [{ op: "delete", nodeId: "row" }], [box("m", "row")], ({ doc }) => expect(doc.nodes.m).toBeUndefined()],
    ["one layer moved to two places", [{ op: "move", nodeId: "title", parentId: "row" }], [box("m", "hero"), { op: "move", nodeId: "title", parentId: "m" }], ({ doc }) => expect(doc.nodes.title!.parentId).toBe("row")],
    ["the same side of the artboard", [style("hero", { width: 1000 })], [style("hero", { width: 900 })], ({ doc }) => expect(doc.frames.hero!.width).toBe(1000)],
    ["an edit of a deleted artboard", [{ op: "delete", nodeId: "hero" }], [text("title", "Mine")], ({ doc }) => expect(doc.frames.hero).toBeUndefined()],
  ])("leave exactly one copy of the person's version where they contradict each other: %s", async (_name, theirs, mine, check) => {
    const found = await meet(theirs, mine);
    check(found);
    expect(found.copies).toHaveLength(1);
    expect(found.copies[0]).toMatch(/^conflict\/canvas\/frame\/hero\/\d+$/);
    expect(found.two.editor.state.conflicts.map(({ copyKey }) => copyKey)).toEqual(found.copies);
    expect(found.one.editor.state.conflicts).toEqual([]);
    // The copy brings back what the person had on screen.
    await finish(found.two.editor.resolveConflict(found.two.editor.state.conflicts[0]!, "restore"));
    expect(Object.values(found.two.editor.state.doc.nodes).some(({ name }) => name === "Hero (your version)")).toBe(true);
    expect(copiesIn(found.cells)).toEqual([]);
  });

  it("keeps undo of the person's own steps after a merge", async () => {
    const { two } = await meet([text("title", "Theirs"), box("t", "row")], [style("title", { color: "#ff0000" }), box("m", "row")]);
    two.editor.undo();
    const { nodes } = two.editor.state.doc;
    expect(nodes.title).toMatchObject({ text: "Theirs" });
    expect(nodes.title!.styles.color).toBeUndefined();
    expect(nodes.row!.children).toEqual(["a", "b", "t"]);
    two.editor.redo();
    expect(two.editor.state.doc.nodes.title!.styles.color).toBe("#ff0000");
    expect(two.editor.state.doc.nodes.row!.children).toContain("m");
  });
});

describe("conflict copies", () => {
  it("never holds an equal one twice, and never replaces one that was there", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    const clash = async (theirs: string, mine: string) => {
      two.editor.edit([text("title", mine)], "Mine");
      one.editor.edit([text("title", theirs)], "Theirs");
      await finish(one.sync.flush());
      await finish(two.sync.flush());
      await vi.advanceTimersByTimeAsync(2000);
    };
    await clash("First", "Mine");
    await clash("Second", "Mine");
    await clash("Third", "Mine");
    expect(copiesIn(cells)).toHaveLength(1);
    expect(two.editor.state.conflicts).toHaveLength(1);
    await clash("Fourth", "Other");
    expect(copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: any) => node.id === "title").text).sort()).toEqual(["Mine", "Other"]);
  });

  it("is not needed when two windows make the same artboards at the same moment, also under different IDs", async () => {
    const cells = new MemoryCells();
    const late = { set: new Promise<void>((resolve) => setTimeout(resolve, 500)) };
    const pages = await finish(Promise.all([0, 1].map((i) => openPage(cells, `page-${i}`, (storage) => ({ ...storage, set: async (key, value, options) => {
      await late.set;
      // One of them names its layers differently, as a version without fixed IDs would.
      return storage.set(key, i ? value.replaceAll('"title"', '"heading"') : value, options);
    } })))));
    await vi.advanceTimersByTimeAsync(5000);
    expect(copiesIn(cells)).toEqual([]);
    for (const { editor } of pages) {
      expect(editor.state.conflicts).toEqual([]);
      expect(editor.state.status).toEqual({ state: "saved" });
    }
    expect(layersIn(cells).size).toBe(5);
  });
});
