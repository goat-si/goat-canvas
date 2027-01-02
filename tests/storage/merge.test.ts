import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { serializeFrame } from "../../src/core/records.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { mergeVersions } from "../../src/core/versions.ts";
import { ConflictCopies } from "../../src/storage/conflictCopies.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";
import { copiesIn, finish, layersIn, openPage, type Page, slow, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const box = (id: string, parentId: string, index?: number): LayerPatchOp => ({ op: "insert", parentId, ...(index === undefined ? {} : { index }), node: { id, tag: "div" } });
const text = (nodeId: string, value: string): LayerPatchOp => ({ op: "update_text", nodeId, text: value });
const style = (nodeId: string, styles: Record<string, string | number>): LayerPatchOp => ({ op: "update_style", nodeId, styles });
const rename = (nodeId: string, name: string): LayerPatchOp => ({ op: "rename", nodeId, name });
const move = (nodeId: string, parentId: string, index?: number): LayerPatchOp => ({ op: "move", nodeId, parentId, ...(index === undefined ? {} : { index }) });

/** Two edit at the same moment, a person and another person or an agent. `theirs` is stored first. */
async function meet(theirs: readonly LayerPatchOp[], mine: readonly LayerPatchOp[], before: readonly LayerPatchOp[] = [], more: (one: Page) => void = () => {}, isAgent = false) {
  const cells = new MemoryCells();
  const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
  one.editor.edit(before, "Before");
  await finish(one.sync.flush());
  await vi.advanceTimersByTimeAsync(1000);
  two.editor.edit(mine, "Mine");
  if (isAgent) expect(await finish(one.patch(theirs))).toMatchObject({ ok: true });
  else one.editor.edit(theirs, "Theirs");
  more(one);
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
    ["an insert and a new order there", [move("b", "row", 0)], [box("m", "row")], ({ doc }) => expect(doc.nodes.row!.children).toEqual(["b", "a", "m"])],
    ["a group of new layers", [text("title", "Theirs")], [box("m", "row", 0), box("m1", "m"), box("m2", "m", 0)], ({ doc }) => expect([doc.nodes.row!.children, doc.nodes.m!.children]).toEqual([["m", "a", "b"], ["m2", "m1"]])],
    ["different fields of one layer", [style("title", { color: "#ff0000" }), rename("title", "Theirs")], [style("title", { opacity: "0.5" }), text("title", "Mine")], ({ doc }) => expect(doc.nodes.title).toMatchObject({ text: "Mine", name: "Theirs", styles: { color: "#ff0000", opacity: "0.5" } })],
    ["the same value twice", [style("title", { color: "#ff0000" })], [style("title", { color: "#ff0000" }), text("a", "Mine")], ({ doc }) => expect([doc.nodes.title!.styles.color, doc.nodes.a!.text]).toEqual(["#ff0000", "Mine"])],
    ["an edit beside a layer that was deleted there", [{ op: "delete", nodeId: "row" }], [text("title", "Mine")], ({ doc }) => expect([doc.nodes.row, doc.nodes.a, doc.nodes.title!.text]).toEqual([undefined, undefined, "Mine"])],
    ["an edit in a group that was moved there", [box("g", "hero", 0), move("row", "g")], [text("a", "Mine")], ({ doc }) => expect([doc.nodes.row!.parentId, doc.nodes.a!.text]).toEqual(["g", "Mine"])],
    ["an edit of a layer that was moved to another artboard", [move("title", "side"), text("title", "Theirs")], [text("title", "Mine"), box("m", "side")], ({ doc }) => expect(doc.nodes.title).toMatchObject({ parentId: "side", text: "Theirs" })],
    ["an edit that was taken back, and someone else's", [text("title", "Theirs")], [text("title", "Mine"), text("title", "Hello"), box("m", "row")], ({ doc }) => expect([doc.nodes.title!.text, doc.nodes.m?.parentId]).toEqual(["Theirs", "row"])],
    ["a new order of the artboards and a new name of their page", [], [move("side", "page-1", 0)], ({ doc }) => expect(doc.pages[0]).toMatchObject({ name: "Theirs", frameIds: ["side", "hero"] })],
  ])("go together: %s", async (name, theirs, mine, check) => {
    const found = await meet(theirs, mine, [], name.includes("page") ? (one) => one.editor.renamePage("page-1", "Theirs") : undefined);
    check(found);
    // Both windows have changed the artboard to which the layer went. That is in doubt, so there is a copy.
    const inDoubt = name.includes("another artboard");
    expect(found.copies).toHaveLength(inDoubt ? 1 : 0);
    if (inDoubt) expect(found.cells.cells.get(found.copies[0]!)!.value).toContain("Mine");
    expect(found.two.editor.state.conflicts).toHaveLength(found.copies.length);
  });

  it.each<[string, LayerPatchOp[], LayerPatchOp[], (doc: CanvasDoc) => unknown, unknown, unknown]>([
    ["an edit of a layer that is gone", [{ op: "delete", nodeId: "row" }], [text("a", "Mine")], (doc) => doc.nodes.a?.text, undefined, "Mine"],
    ["an insert into a layer that is gone", [{ op: "delete", nodeId: "row" }], [box("m", "row")], (doc) => doc.nodes.m?.parentId, undefined, "row"],
    ["an edit in an artboard that is gone", [{ op: "delete", nodeId: "hero" }], [text("title", "Mine")], (doc) => doc.nodes.title?.text, undefined, "Mine"],
    ["a new order in a group that is gone", [{ op: "delete", nodeId: "row" }], [move("b", "row", 0)], (doc) => doc.nodes.row?.children, undefined, ["b", "a", "c", "d"]],
    ["two new orders of one list", [move("b", "row", 3)], [move("b", "row", 0)], (doc) => doc.nodes.row?.children, ["a", "c", "d", "b"], ["b", "a", "c", "d"]],
    ["new orders of two lists", [move("row", "hero", 0)], [move("b", "row", 0)], (doc) => [doc.nodes.hero?.children, doc.nodes.row?.children], [["row", "title"], ["a", "b", "c", "d"]], [["title", "row"], ["b", "a", "c", "d"]]],
    ["a move and an edit", [text("a", "Theirs")], [move("title", "row")], (doc) => [doc.nodes.title?.parentId, doc.nodes.a?.text], ["hero", "Theirs"], ["row", "First"]],
    ["two moves of one layer", [move("title", "row", 4)], [move("title", "row", 0)], (doc) => doc.nodes.row?.children, ["a", "b", "c", "d", "title"], ["title", "a", "b", "c", "d"]],
    ["a deletion and an edit beside it", [text("title", "Theirs")], [{ op: "delete", nodeId: "row" }], (doc) => [doc.nodes.row?.id, doc.nodes.title?.text], ["row", "Theirs"], [undefined, "Hello"]],
    ["a name", [text("title", "Theirs")], [rename("title", "Mine")], (doc) => [doc.nodes.title?.name, doc.nodes.title?.text], ["Title", "Theirs"], ["Mine", "Hello"]],
    ["the size of the artboard", [style("hero", { left: 50 })], [style("hero", { width: 900 })], (doc) => [doc.frames.hero?.x, doc.frames.hero?.width], [50, 800], [0, 900]],
    ["text in a box that holds layers now", [box("t", "side")], [text("side", "Mine")], (doc) => [doc.nodes.side?.children, doc.nodes.side?.text], [["t"], undefined], [[], "Mine"]],
  ])("leave one copy of the person's version and take the other one where that is in doubt: %s", async (_name, theirs, mine, value, shown, kept) => {
    const found = await meet(theirs, mine, [box("c", "row"), box("d", "row")]);
    expect(value(found.doc)).toEqual(shown);
    expect(found.copies).toHaveLength(1);
    const { frame, nodes } = stored(found.cells, found.copies[0]!);
    expect(value({ frames: { [frame.id]: frame }, nodes: Object.fromEntries(nodes.map((node: any) => [node.id, node])) } as unknown as CanvasDoc)).toEqual(kept);
    expect(found.two.editor.state.conflicts.map(({ copyKey }) => copyKey)).toEqual(found.copies);
    expect(found.one.editor.state.conflicts).toEqual([]);
    // The copy brings back what the person had on screen.
    await finish(found.two.editor.resolveConflict(found.two.editor.state.conflicts[0]!, "restore"));
    expect(Object.values(found.two.editor.state.doc.nodes).some(({ name }) => name.endsWith("(your version)"))).toBe(true);
    expect(copiesIn(found.cells)).toEqual([]);
  });

  /** What a field shows after the merge, after undo, and after redo. */
  it.each<[string, LayerPatchOp[], LayerPatchOp[], (doc: CanvasDoc) => unknown, unknown, unknown]>([
    ["the same text", [text("title", "Theirs")], [text("title", "Mine")], (doc) => doc.nodes.title!.text, "Mine", "Theirs"],
    ["the same style", [style("title", { color: "#ff0000" })], [style("title", { color: "#0000ff" })], (doc) => doc.nodes.title!.styles.color, "#0000ff", "#ff0000"],
    ["a style that they removed", [style("title", { "font-size": null as never })], [style("title", { "font-size": 50 })], (doc) => doc.nodes.title!.styles["font-size"], "50px", undefined],
    ["the same attribute", [{ op: "update_attrs", nodeId: "title", attrs: { title: "Theirs" } }], [{ op: "update_attrs", nodeId: "title", attrs: { title: "Mine" } }], (doc) => doc.nodes.title!.attrs.title, "Mine", "Theirs"],
    ["a text that they have moved to another artboard as well", [move("title", "side"), text("title", "Theirs")], [text("title", "Mine")], (doc) => doc.nodes.title!.text, "Mine", "Theirs"],
  ])("show the person's value where an agent has set the same, and undo leads back to that: %s", async (_name, theirs, mine, value, now, before) => {
    const { cells, one, two, doc, copies } = await meet(theirs, mine, [], undefined, true);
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

  it("leave a copy where three people have set the same text, so that nobody's words depend on the undo of someone else", async () => {
    const cells = new MemoryCells();
    const names = ["One", "Two", "Three"];
    const pages: Page[] = [];
    for (const name of names) pages.push(await openPage(cells, name));
    for (const [i, { editor }] of pages.entries()) editor.edit([text("title", names[i]!)], "Text");
    for (const { sync } of pages) await finish(sync.flush());
    await vi.advanceTimersByTimeAsync(3000);
    for (const { editor } of [...pages, await openPage(cells, "fresh")]) expect(editor.state.doc.nodes.title!.text).toBe("One");
    expect(copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: any) => node.id === "title").text).sort()).toEqual(["Three", "Two"]);
    expect(pages.map(({ editor }) => editor.state.conflicts.length)).toEqual([0, 1, 1]);
  });

  it.each([[["First", "Second", "Third"]], [["First", "Hello", "Last"]]])("lead back step by step, the person's own steps first and then the agent's value: %s", async (steps) => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    two.editor.edit([text("title", "Saved before")], "Before");
    two.editor.edit([text("title", "Hello")], "Before");
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    for (const value of steps) two.editor.edit([text("title", value)], value);
    expect(await finish(one.patch([text("title", "Theirs")]))).toMatchObject({ ok: true });
    await finish(two.sync.flush());
    const seen = [two.editor.state.doc.nodes.title!.text];
    for (let i = 0; i < 3; i += 1) {
      two.editor.undo();
      seen.push(two.editor.state.doc.nodes.title!.text);
    }
    expect(seen).toEqual([...steps].reverse().concat("Theirs"));
  });

  it("keep the agent's value within reach when the person's last edit was an undo", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    two.editor.edit([text("title", "Mine")], "Mine");
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    two.editor.undo();
    expect(await finish(one.patch([text("title", "Theirs")]))).toMatchObject({ ok: true });
    await finish(two.sync.flush());
    expect(two.editor.state.doc.nodes.title!.text).toBe("Hello");
    two.editor.undo();
    expect(two.editor.state.doc.nodes.title!.text).toBe("Theirs");
    two.editor.redo();
    two.editor.redo();
    expect(two.editor.state.doc.nodes.title!.text).toBe("Mine");
    expect(copiesIn(cells)).toEqual([]);
  });

  it("leave a copy in the window whose move to another artboard gives way", async () => {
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
    expect(new Set(places).size).toBe(1);
    const loser = places[0] === "side" ? "third" : "side";
    expect(copiesIn(cells).map((key) => key.split("/")[3])).toEqual([loser]);
    expect(stored(cells, copiesIn(cells)[0]!).nodes.find((node: any) => node.id === "title").parentId).toBe(loser);
  });

  it("undo a new order although someone else has put in a layer since", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    two.editor.edit([move("b", "row", 0)], "Order");
    await finish(two.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    one.editor.edit([box("t", "row")], "Insert");
    await finish(one.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    expect(two.editor.state.doc.nodes.row!.children).toEqual(["b", "a", "t"]);
    two.editor.undo();
    expect(two.editor.state.doc.nodes.row!.children).toEqual(["a", "b", "t"]);
  });

  describe("in an instance of a component", () => {
    const open = async () => {
      const cells = new MemoryCells();
      const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
      one.editor.edit([{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }], "Before");
      await finish(one.sync.flush());
      await vi.advanceTimersByTimeAsync(1000);
      const copy = (page: Page) => Object.values(page.editor.state.doc.nodes).find((node) => node.sourceId === "a")!;
      const save = async (...pages: Page[]) => {
        for (const { sync } of pages) await finish(sync.flush());
        await vi.advanceTimersByTimeAsync(3000);
      };
      return { cells, one, two, copy, save, id: copy(one).id };
    };

    it("leave one copy when both set the same text", async () => {
      const { cells, one, two, copy, save, id } = await open();
      two.editor.edit([text(id, "Mine")], "Mine");
      one.editor.edit([text(id, "Theirs")], "Theirs");
      await save(one, two);
      for (const page of [one, two]) expect(copy(page)).toMatchObject({ text: "Theirs", overrides: ["text"] });
      expect(copiesIn(cells)).toHaveLength(1);
      expect(cells.cells.get(copiesIn(cells)[0]!)!.value).toContain("Mine");
    });

    it("leave one copy when the text of the instance was taken back to that of the master", async () => {
      const { cells, one, two, copy, save, id } = await open();
      one.editor.edit([text(id, "Own text")], "Text");
      await save(one);
      one.editor.undo();
      two.editor.edit([text(id, "Mine")], "Mine");
      await save(one, two);
      for (const page of [one, two]) expect(copy(page).text).toBe("First");
      expect(copiesIn(cells)).toHaveLength(1);
      expect(cells.cells.get(copiesIn(cells)[0]!)!.value).toContain("Mine");
    });

    it("go together when one edits the master and the other something beside the instance", async () => {
      const { cells, one, two, copy, save } = await open();
      two.editor.edit([text("a", "From the master"), box("m", "side")], "Mine");
      one.editor.edit([style("side", { color: "#ff0000" }), text("title", "Theirs")], "Theirs");
      await save(one, two);
      for (const page of [one, two]) {
        expect(copy(page).text).toBe("From the master");
        expect(page.editor.state.doc.nodes).toMatchObject({ title: { text: "Theirs" }, side: { styles: { color: "#ff0000" } }, m: { parentId: "side" } });
      }
      expect(copiesIn(cells)).toEqual([]);
    });
  });

  it.each(["storage_timeout", "quota_exceeded"])("leave a copy when a save without success (%s) is followed by someone else's deletion", async (code) => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    one.editor.edit([move("title", "side"), { op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }], "Before");
    await finish(one.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    // The artboard of the instance is stored later. Both windows give the new layer in it the same ID meanwhile, so that layer does
    // not show that a save has arrived.
    const send = one.storage.set;
    vi.spyOn(one.storage, "set").mockImplementationOnce(send).mockRejectedValueOnce(new Error("quota_exceeded"));
    one.editor.edit([box("new", "row")], "Theirs");
    await finish(one.sync.flush());
    await vi.advanceTimersByTimeAsync(100);
    expect(Object.values(two.editor.state.doc.nodes).filter(({ sourceId }) => sourceId === "new")).toHaveLength(1);
    vi.spyOn(two.storage, "set").mockRejectedValueOnce(new Error(code));
    two.editor.edit([text("title", "My words")], "Mine");
    await finish(two.sync.flush());
    one.editor.edit([{ op: "delete", nodeId: "title" }], "Theirs");
    await finish(one.sync.flush());
    await vi.advanceTimersByTimeAsync(20_000);
    const visible = [...cells.cells.values()].some(({ value }) => value?.includes("My words"));
    expect([visible, two.editor.state.status]).toEqual([true, { state: "saved" }]);
  });

  it("never pass for an earlier edit after the window has gone back to an older version", async () => {
    const found = await meet([rename("title", "Theirs")], [rename("title", "Mine"), text("title", "First words")]);
    expect(found.copies).toHaveLength(1);
    found.two.editor.edit([text("title", "Second words")], "Mine");
    const copied = stored(found.cells, found.copies[0]!).nodes.find(({ id }: any) => id === "title").edits.text;
    expect(copied).toMatch(/^1\./);
    expect(found.two.editor.state.doc.nodes.title!.edits!.text).toMatch(/^1\./);
    expect(found.two.editor.state.doc.nodes.title!.edits!.text).not.toBe(copied);
  });

  it("leave a new artboard its place in the list although it has not arrived yet", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    const send = one.storage.set;
    const refuse = vi.spyOn(one.storage, "set").mockImplementation((key, value, options) => (key.endsWith("/third") ? Promise.reject(new Error("storage_timeout")) : send(key, value, options)));
    one.editor.edit([{ op: "insert", parentId: "page-1", index: 1, node: { id: "third", tag: "div" } }], "New");
    await finish(one.sync.flush());
    expect(stored(cells, "canvas/index").pages[0].frameIds).toEqual(["hero", "third", "side"]);
    await vi.advanceTimersByTimeAsync(100);
    two.editor.renamePage("page-1", "Renamed");
    await finish(two.sync.flush());
    refuse.mockRestore();
    await vi.advanceTimersByTimeAsync(20_000);
    const fresh = await openPage(cells, "fresh");
    for (const { editor } of [one, two, fresh]) expect(editor.state.doc.pages).toEqual([{ id: "page-1", name: "Renamed", frameIds: ["hero", "third", "side"] }]);
  });

  it("stay with a layer that has left an artboard, also if that is deleted right after", async () => {
    const cells = new MemoryCells();
    const [one, two, three] = [await openPage(cells, "one"), await openPage(cells, "two"), await openPage(cells, "three")];
    // One person moves the layer to another artboard while another one types into it.
    two.editor.edit([move("title", "side")], "Move");
    three.editor.edit([text("title", "My words")], "Type");
    const send = two.storage.set;
    vi.spyOn(two.storage, "set").mockImplementation((key, value, options) => (key.endsWith("/hero") ? Promise.reject(new Error("storage_timeout")) : send(key, value, options)));
    await finish(Promise.all([two.sync.flush(), three.sync.flush()]));
    await vi.advanceTimersByTimeAsync(100);
    expect(one.editor.state.doc.nodes.title).toMatchObject({ parentId: "side", text: "My words" });
    expect([layersIn(cells).get("title").text, layersIn(cells, "side").get("title").text]).toEqual(["My words", "Hello"]);
    two.sync.stop();
    // The artboard is deleted here, and something else arrives before that is stored.
    one.editor.edit([{ op: "delete", nodeId: "hero" }], "Delete");
    three.editor.edit([{ op: "insert", parentId: "page-1", node: { id: "third", tag: "div" } }], "New");
    await finish(three.sync.flush());
    await finish(one.sync.flush());
    await vi.advanceTimersByTimeAsync(10_000);
    const fresh = await openPage(cells, "fresh");
    expect([fresh.editor.state.doc.frames.hero, fresh.editor.state.doc.nodes.title]).toEqual([undefined, expect.objectContaining({ parentId: "side", text: "My words" })]);
  });

  it.each<[string, LayerPatchOp[], (doc: CanvasDoc) => unknown, unknown]>([
    ["a new order", [move("b", "row", 0)], (doc) => doc.nodes.row!.children, ["b", "a"]],
    ["a name", [rename("title", "Mine")], (doc) => doc.nodes.title!.name, "Mine"],
    ["a deletion", [{ op: "delete", nodeId: "row" }], (doc) => doc.nodes.row, undefined],
    ["a deleted artboard", [{ op: "delete", nodeId: "side" }], (doc) => doc.frames.side, undefined],
  ])("are stored without a copy when the newer version has a new revision only: %s", async (_name, mine, value, shown) => {
    const cells = new MemoryCells();
    const [one, other] = [await openPage(cells, "one"), memoryStorage(cells, "two")];
    const again = async (key: string) => {
      const there = await other.getWithRev(key);
      if (there) await other.set(key, there.value);
    };
    // The revision changes right before the save arrives, once for each record.
    const done = new Set<string>();
    const first = async (key: string) => void (!done.has(key) && done.add(key) && (await again(key)));
    const { set, delete: remove } = one.storage;
    vi.spyOn(one.storage, "set").mockImplementation((key, next, options) => first(key).then(() => set(key, next, options)));
    vi.spyOn(one.storage, "delete").mockImplementation((key, options) => first(key).then(() => remove(key, options)));
    one.editor.edit(mine, "Mine");
    await finish(one.sync.flush());
    const fresh = await openPage(cells, "fresh");
    for (const { editor } of [one, fresh]) expect(value(editor.state.doc)).toEqual(shown);
    expect([copiesIn(cells), one.editor.state.conflicts, one.editor.state.status]).toEqual([[], [], { state: "saved" }]);
  });

  it.each([["before the layer was saved", true], ["right before it, after both had saved", false]])("come back with redo exactly where they were, although someone else has put in a layer %s", async (_when, isFirst) => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    const save = async (...pages: Page[]) => {
      for (const { sync } of pages) await finish(sync.flush());
      await vi.advanceTimersByTimeAsync(2000);
    };
    two.editor.edit([box("mine", "row")], "Mine");
    if (!isFirst) await save(two);
    one.editor.edit([isFirst ? box("peer", "row") : box("peer", "row", 2)], "Peer");
    await save(one, two);
    const list = () => layersIn(cells).get("row").children;
    expect(list()).toEqual(["a", "b", "peer", "mine"]);
    for (let i = 0; i < 2; i += 1) {
      two.editor.undo();
      await save(two);
      expect(list()).toEqual(["a", "b", "peer"]);
      two.editor.redo();
      await save(two);
      expect(list()).toEqual(["a", "b", "peer", "mine"]);
    }
  });

  it("do not take away with undo what someone else has set to the same value", async () => {
    const { two, doc } = await meet([text("title", "Same"), style("title", { color: "#ff0000" })], [text("title", "Same"), style("title", { color: "#0000ff" })], [], undefined, true);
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
    // It belongs to both from now on, so the one that goes on does not take it away from the other.
    await one.write(id, value.replace("Hello", "Newer"));
    expect(cells.cells.get(two.keyOf(id))?.value).toBe(value);
  });

  it.each([5, 15, 30, 60, 90, 130, 300])("is written once when that happens around a full minute, %i ms apart", async (apart) => {
    const cells = new MemoryCells();
    const value = serializeFrame(sampleDoc(), "hero")!;
    const copies = (name: string) => {
      const storage = slow(20, 20)(memoryStorage(cells, name));
      return new ConflictCopies(storage, async (key, next, expectedRev) => {
        const options = expectedRev === undefined ? undefined : { expectedRev };
        if (next !== null) return (await storage.set(key, next, options)).rev;
        await storage.delete(key, options);
        return 0;
      });
    };
    const [one, two] = [copies("one"), copies("two")];
    vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000 - 24);
    const first = one.write("canvas/frame/hero", value);
    await vi.advanceTimersByTimeAsync(apart);
    // The first look for an equal copy takes 20 ms. Then one key is made just before the full minute, and the other just after it.
    const second = two.write("canvas/frame/hero", value);
    await finish(Promise.all([first, second]));
    expect(copiesIn(cells)).toHaveLength(1);
    expect([one.keyOf("canvas/frame/hero"), two.keyOf("canvas/frame/hero")]).toEqual([copiesIn(cells)[0], copiesIn(cells)[0]]);
  });

  it("never changes and never goes away under a window that can have listed it", async () => {
    const { cells, one, two, id, value } = clients();
    await one.write(id, value);
    await two.write(id, value);
    await one.write(id, value.replace("Hello", "Newer"));
    expect(cells.cells.get(two.keyOf(id))?.value).toBe(value);
    expect(copiesIn(cells)).toHaveLength(2);
    const newer = one.keyOf(id);
    await one.write(id, value.replace("Hello", "Newest"));
    expect(copiesIn(cells).sort()).toEqual([newer, one.keyOf(id), two.keyOf(id)].sort());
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

it("a layer that one window has let go of its master and another one has edited keeps no overrides, whichever version is read first", () => {
  const linked = applyLayerPatches(sampleDoc(), [{ op: "create_component", nodeId: "title" }, { op: "instantiate_component", nodeId: "title", parentId: "row" }]).doc;
  const { id } = Object.values(linked.nodes).find(({ instanceOf }) => instanceOf === "title")!;
  const free = applyLayerPatches({ ...linked, author: "one" }, [{ op: "detach_instance", nodeId: id }]).doc.nodes[id]!;
  const edited = applyLayerPatches({ ...linked, author: "two" }, [text(id, "Mine"), { op: "toggle", nodeId: id, hidden: true }]).doc.nodes[id]!;
  expect(edited.overrides).toContain("text");
  for (const merged of [mergeVersions(free, edited), mergeVersions(edited, free)]) {
    expect(merged).toMatchObject({ text: "Mine", hidden: true });
    expect([merged.instanceOf, merged.overrides]).toEqual([undefined, undefined]);
  }
});
