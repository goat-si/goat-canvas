import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { serializeFrame } from "../../src/core/records.ts";
import { ConflictCopies } from "../../src/storage/conflictCopies.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";
import { copiesIn, finish, layersIn, openPage, type Page, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const box = (id: string, parentId: string, index?: number): LayerPatchOp => ({ op: "insert", parentId, ...(index === undefined ? {} : { index }), node: { id, tag: "div" } });
const text = (nodeId: string, value: string): LayerPatchOp => ({ op: "update_text", nodeId, text: value });
const style = (nodeId: string, styles: Record<string, string | number>): LayerPatchOp => ({ op: "update_style", nodeId, styles });
const move = (nodeId: string, parentId: string, index?: number): LayerPatchOp => ({ op: "move", nodeId, parentId, ...(index === undefined ? {} : { index }) });

/** Two people edit at the same moment. `theirs` is stored first. */
async function meet(theirs: readonly LayerPatchOp[], mine: readonly LayerPatchOp[], before: readonly LayerPatchOp[] = []) {
  const cells = new MemoryCells();
  const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
  one.editor.edit(before, "Before");
  await finish(one.sync.flush());
  await vi.advanceTimersByTimeAsync(1000);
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
    ["two new orders of different layers", [move("row", "hero", 0)], [move("b", "row", 0)], ({ doc }) => expect([doc.nodes.hero!.children, doc.nodes.row!.children]).toEqual([["row", "title"], ["b", "a"]])],
    ["an edit that was taken back, and someone else's", [text("title", "Theirs")], [text("title", "Mine"), text("title", "Hello"), box("m", "row")], ({ doc }) => expect([doc.nodes.title!.text, doc.nodes.m?.parentId]).toEqual(["Theirs", "row"])],
  ])("go together without a copy: %s", async (_name, theirs, mine, check) => {
    const found = await meet(theirs, mine);
    check(found);
    expect(found.copies).toEqual([]);
    expect(found.two.editor.state.conflicts).toEqual([]);
  });

  it.each<[string, LayerPatchOp[], LayerPatchOp[], (found: Awaited<ReturnType<typeof meet>>) => void]>([
    ["an edit of a deleted layer", [{ op: "delete", nodeId: "row" }], [text("a", "Mine")], ({ doc }) => expect(doc.nodes.a).toBeUndefined()],
    ["an insert into a deleted layer", [{ op: "delete", nodeId: "row" }], [box("m", "row")], ({ doc }) => expect(doc.nodes.m).toBeUndefined()],
    ["an edit of a deleted artboard", [{ op: "delete", nodeId: "hero" }], [text("title", "Mine")], ({ doc }) => expect(doc.frames.hero).toBeUndefined()],
  ])("leave exactly one copy of the person's version where the place of an edit is gone: %s", async (_name, theirs, mine, check) => {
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

  /** What a field shows after the merge, after undo, and after redo. */
  it.each<[string, LayerPatchOp[], LayerPatchOp[], (doc: CanvasDoc) => unknown, unknown, unknown]>([
    ["the same text", [text("title", "Theirs")], [text("title", "Mine")], (doc) => doc.nodes.title!.text, "Mine", "Theirs"],
    ["the same style", [style("title", { color: "#ff0000" })], [style("title", { color: "#0000ff" })], (doc) => doc.nodes.title!.styles.color, "#0000ff", "#ff0000"],
    ["a style that they removed", [style("title", { "font-size": null as never })], [style("title", { "font-size": 50 })], (doc) => doc.nodes.title!.styles["font-size"], "50px", undefined],
    ["the same side of the artboard", [style("hero", { width: 1000 })], [style("hero", { width: 900 })], (doc) => doc.frames.hero!.width, 900, 1000],
    ["one layer moved to two places", [move("title", "row")], [box("m", "hero"), move("title", "m")], (doc) => doc.nodes.title?.parentId, "m", "row"],
    ["one layer moved to two artboards", [move("title", "side")], [move("title", "third")], (doc) => doc.nodes.title?.parentId, "third", "side"],
  ])("show the person's value where both have set the same, and undo leads back to the other one: %s", async (_name, theirs, mine, value, now, before) => {
    const { cells, one, two, doc, copies } = await meet(theirs, mine, [box("third", "page-1")]);
    expect([value(doc), copies, two.editor.state.conflicts]).toEqual([now, [], []]);
    expect(two.editor.state.history.past).toHaveLength(1);
    two.editor.undo();
    expect(value(two.editor.state.doc)).toBe(before);
    await vi.advanceTimersByTimeAsync(3000);
    expect(value(one.editor.state.doc), "the other window follows").toBe(before);
    two.editor.redo();
    expect(value(two.editor.state.doc)).toBe(now);
    await vi.advanceTimersByTimeAsync(3000);
    expect([value((await openPage(cells, "later")).editor.state.doc), copiesIn(cells)]).toEqual([now, []]);
  });

  it("lead back step by step: the person's own steps first, then the other's value", async () => {
    const { two } = await meet([text("title", "Theirs")], [text("title", "Mine")]);
    const cells = new MemoryCells();
    const [one, mine] = [await openPage(cells, "one"), await openPage(cells, "two")];
    for (const value of ["First", "Second", "Third"]) mine.editor.edit([text("title", value)], value);
    one.editor.edit([text("title", "Theirs")], "Theirs");
    await finish(one.sync.flush());
    await finish(mine.sync.flush());
    const seen = [mine.editor.state.doc.nodes.title!.text];
    for (let i = 0; i < 3; i += 1) {
      mine.editor.undo();
      seen.push(mine.editor.state.doc.nodes.title!.text);
    }
    expect(seen).toEqual(["Third", "Second", "First", "Theirs"]);
    // An edit that undo has made comes before a newer value too, and the way back to that value is undo again.
    two.editor.undo();
    expect(two.editor.state.doc.nodes.title!.text).toBe("Theirs");
  });

  it("keep the other's value within reach when the person's last edit was an undo", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    two.editor.edit([text("title", "Mine")], "Mine");
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    two.editor.undo();
    one.editor.edit([text("title", "Theirs")], "Theirs");
    await finish(one.sync.flush());
    await finish(two.sync.flush());
    expect(two.editor.state.doc.nodes.title!.text).toBe("Hello");
    two.editor.undo();
    expect(two.editor.state.doc.nodes.title!.text).toBe("Theirs");
    two.editor.redo();
    two.editor.redo();
    expect(two.editor.state.doc.nodes.title!.text).toBe("Mine");
    expect(copiesIn(cells)).toEqual([]);
  });

  it("keep a move to another page while the artboard is resized, also if the news of the page comes late", async () => {
    const cells = new MemoryCells();
    const one = await openPage(cells, "one");
    const two = await openPage(cells, "two", (storage) => ({ ...storage, onChange: (callback) => storage.onChange((event) => void setTimeout(() => callback(event), 1000)) }));
    two.editor.edit([style("hero", { width: 900 })], "Resize");
    one.editor.addPage();
    const page = one.editor.state.pageId;
    one.editor.edit([move("hero", page)], "Move");
    await finish(one.sync.flush());
    await finish(two.sync.flush());
    expect(stored(cells, "canvas/frame/hero").frame).toMatchObject({ pageId: page, width: 900 });
  });

  it("find a layer in its new artboard, although the news of that comes after the news of the old one", async () => {
    const cells = new MemoryCells();
    const one = await openPage(cells, "one");
    const two = await openPage(cells, "two", (storage) => ({ ...storage, onChange: (callback) => storage.onChange((event) => void setTimeout(() => callback(event), event.key.endsWith("/side") ? 5000 : 0)) }));
    two.editor.edit([text("title", "Mine")], "Mine");
    one.editor.edit([move("title", "side"), text("title", "Theirs")], "Theirs");
    await finish(one.sync.flush());
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(10_000);
    for (const { editor } of [one, two]) expect(editor.state.doc.nodes.title).toMatchObject({ parentId: "side", text: "Mine" });
    expect(copiesIn(cells)).toEqual([]);
  });

  it("store one of two moves once more if both were stored before either was heard of", async () => {
    const cells = new MemoryCells();
    const late = (storage: ReturnType<typeof memoryStorage>) => ({ ...storage, onChange: (callback: Parameters<typeof storage.onChange>[0]) => storage.onChange((event) => void setTimeout(() => callback(event), 2000)) });
    const [one, two] = [await openPage(cells, "one", late), await openPage(cells, "two", late)];
    one.editor.edit([box("third", "page-1")], "Before");
    await vi.advanceTimersByTimeAsync(5000);
    one.editor.edit([move("title", "side")], "Move");
    two.editor.edit([move("title", "third")], "Move");
    await finish(one.sync.flush());
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(20_000);
    const places = [one, two, await openPage(cells, "fresh")].map(({ editor }) => editor.state.doc.nodes.title?.parentId);
    expect(places).toEqual(["third", "third", "third"]);
    two.editor.undo();
    expect(two.editor.state.doc.nodes.title?.parentId).toBe("side");
  });

  it("join two new orders of one list, and undo only the own one", async () => {
    const { two, doc } = await meet([move("d", "row", 2)], [move("b", "row", 0)], [box("c", "row"), box("d", "row")]);
    expect(doc.nodes.row!.children).toEqual(["b", "a", "d", "c"]);
    two.editor.undo();
    expect(two.editor.state.doc.nodes.row!.children).toEqual(["a", "b", "d", "c"]);
    const later = await meet([box("t", "row")], [move("b", "row", 0)]);
    expect(later.doc.nodes.row!.children).toEqual(["b", "a", "t"]);
    later.two.editor.undo();
    expect(later.two.editor.state.doc.nodes.row!.children).toEqual(["a", "b", "t"]);
  });

  it("turn text into a layer when the box gets others, whatever its ID is, and undo and redo it there", async () => {
    const { two, doc, copies } = await meet([box("t", "side")], [text("side", "First"), text("side", "Same text")], [{ op: "insert", parentId: "row", node: { id: "side-text", tag: "span", text: "Same text" } }]);
    const shown = (nodes: CanvasDoc["nodes"]) => nodes.side!.children.map((id) => nodes[id]!.text ?? id);
    expect([shown(doc.nodes), copies]).toEqual([["Same text", "t"], []]);
    two.editor.undo();
    expect(shown(two.editor.state.doc.nodes)).toEqual(["t"]);
    two.editor.redo();
    expect(shown(two.editor.state.doc.nodes)).toEqual(["Same text", "t"]);
  });

  it("come before someone else's override of the same instance, and undo leads back to that override", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    one.editor.edit([{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }], "Before");
    await finish(one.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    const copy = (page: Page) => Object.values(page.editor.state.doc.nodes).find((node) => node.sourceId === "a")!;
    const { id } = copy(two);
    two.editor.edit([text(id, "Mine")], "Mine");
    one.editor.edit([text(id, "Theirs")], "Theirs");
    await finish(one.sync.flush());
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(3000);
    for (const page of [one, two]) expect(copy(page)).toMatchObject({ text: "Mine", overrides: ["text"] });
    two.editor.undo();
    expect(copy(two)).toMatchObject({ text: "Theirs", overrides: ["text"] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(copy(one)).toMatchObject({ text: "Theirs", overrides: ["text"] });
    expect(copiesIn(cells)).toEqual([]);
  });

  it("do not take away with undo what someone else has set to the same value", async () => {
    const { two, doc } = await meet([text("title", "Same"), style("title", { color: "#ff0000" })], [text("title", "Same"), style("title", { color: "#0000ff" })]);
    expect(doc.nodes.title).toMatchObject({ text: "Same", styles: { color: "#0000ff" } });
    while (two.editor.state.history.past.length > 0) two.editor.undo();
    expect(two.editor.state.doc.nodes.title).toMatchObject({ text: "Same", styles: { color: "#ff0000" } });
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
    /** The other window deletes the layer in which the person has an unsaved edit, and takes that back later. */
    const clash = async (mine: string) => {
      two.editor.edit([text("title", mine)], "Mine");
      one.editor.edit([{ op: "delete", nodeId: "title" }], "Delete");
      await finish(one.sync.flush());
      await finish(two.sync.flush());
      await vi.advanceTimersByTimeAsync(2000);
      one.editor.undo();
      await finish(one.sync.flush());
      await vi.advanceTimersByTimeAsync(2000);
      expect(two.editor.state.doc.nodes.title!.text).toBe("Hello");
    };
    for (let i = 0; i < 3; i += 1) await clash("Mine");
    expect(copiesIn(cells)).toHaveLength(1);
    expect(two.editor.state.conflicts).toHaveLength(1);
    await clash("Other");
    expect(copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: any) => node.id === "title").text).sort()).toEqual(["Mine", "Other"]);
  });

  const clients = () => {
    const cells = new MemoryCells();
    const open = (name: string) => {
      const storage = memoryStorage(cells, name);
      return new ConflictCopies(storage, async (key, value, expectedRev) => (value === null ? (await storage.delete(key, { expectedRev }), 0) : (await storage.set(key, value, { expectedRev })).rev));
    };
    return { cells, one: open("one"), two: open("two"), id: "canvas/frame/hero", value: serializeFrame(sampleDoc(), "hero")! };
  };

  it("is written once when two windows set the same aside at the same moment", async () => {
    const { cells, one, two, id, value } = clients();
    await Promise.all([one.write(id, value), two.write(id, value)]);
    expect(copiesIn(cells)).toEqual([one.keyOf(id)]);
    expect(two.keyOf(id)).toBe(one.keyOf(id));
  });

  it("never changes under a window that relies on it, and leaves nothing behind otherwise", async () => {
    const { cells, one, two, id, value } = clients();
    await one.write(id, value);
    await two.write(id, value);
    await one.write(id, value.replace("Hello", "Newer"));
    expect(cells.cells.get(two.keyOf(id))?.value).toBe(value);
    expect(copiesIn(cells)).toHaveLength(2);
    await one.write(id, value.replace("Hello", "Newest"));
    expect(copiesIn(cells).sort()).toEqual([one.keyOf(id), two.keyOf(id)].sort());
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
