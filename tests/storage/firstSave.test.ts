import { describe, expect, it } from "vitest";
import { createDemoDoc } from "../../src/core/seed.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { parseFrame } from "../../src/core/records.ts";
import { Editor, saveStatusOf } from "../../src/state/editor.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";

const SAMPLE = ["demo-hero", "demo-pricing", "demo-mobile"];
const KEYS = ["canvas/index", ...SAMPLE.map((id) => `canvas/frame/${id}`)];
const remove = (...ids: string[]): LayerPatchOp[] => ids.map((nodeId) => ({ op: "delete", nodeId }));

const settle = async () => {
  for (let i = 0; i < 80; i += 1) await Promise.resolve();
};
async function openWindow(cells: MemoryCells, name = "window", change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage, sample: (() => CanvasDoc) | null = createDemoDoc) {
  const editor = new Editor();
  const sync = new DocSync(change(memoryStorage(cells, name)), {
    getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed), onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
  });
  const { doc, empty } = await sync.load(sample ?? undefined);
  editor.load(empty ? createDemoDoc() : doc);
  editor.sync = sync;
  editor.onDocChange = (source) => void (source !== "remote" && sync.noteChange());
  sync.start();
  await settle();
  return { editor, sync, frames: () => Object.keys(editor.state.doc.frames), edit: (...ops: LayerPatchOp[]) => editor.edit(ops, "Edit"), status: () => saveStatusOf(editor.state).state };
}
/** A window of the version before, which does not know the note in the page list. It neither sees it nor writes it again. */
const openOlder = (cells: MemoryCells) => openWindow(cells, "older", (storage) => {
  const strip = (value: string) => {
    const { unwritten, ...record } = JSON.parse(value);
    return JSON.stringify(record);
  };
  return { ...storage, set: (key, value, options) => storage.set(key, strip(value), options), async getWithRev(key) {
    const found = await storage.getWithRev(key);
    return found && { ...found, value: strip(found.value) };
  } };
}, null);
const stored = (cells: MemoryCells) => [...cells.cells].filter(([, { value }]) => value !== null).map(([key]) => key);
/** A storage in which the first save has come as far as `count` records. */
async function interrupted(count: number, change?: (storage: CanvasStorage) => CanvasStorage) {
  const cells = new MemoryCells();
  let left = count;
  const first = await openWindow(cells, "first", (storage) => ({ ...(change?.(storage) ?? storage), set: (key, value, options) => (left-- > 0 ? storage.set(key, value, options) : new Promise(() => {})) }));
  void first.sync.flush();
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
  expect(stored(cells)).toEqual(KEYS.slice(0, count));
  return cells;
}

describe("a first save that the window did not live to finish", () => {
  it.each([1, 2, 3])("is finished by the next window at once (%i of 4 records)", async (count) => {
    const cells = await interrupted(count);
    const again = await openWindow(cells);
    expect(stored(cells).sort()).toEqual([...KEYS].sort());
    expect([again.frames().sort(), again.status(), again.editor.state.conflicts]).toEqual([[...SAMPLE].sort(), "saved", []]);
    expect(again.editor.state.doc.pages[0]!.frameIds).toEqual(SAMPLE);
    expect(Object.keys(again.editor.state.doc.nodes)).toHaveLength(Object.keys(createDemoDoc().nodes).length);
    again.edit({ op: "rename", nodeId: "demo-mobile", name: "Phone" });
    await again.sync.flush();
    const last = await openWindow(cells);
    expect([last.frames().sort(), last.editor.state.doc.nodes["demo-mobile"]!.name, last.status()]).toEqual([[...SAMPLE].sort(), "Phone", "saved"]);
  });

  it("can stop halfway again and again", async () => {
    const cells = await interrupted(1);
    // The last write only takes the note out of the page list.
    for (const [count, isSaved] of [[2, false], [3, false], [4, false], [4, true]] as const) {
      let left = 1;
      const again = await openWindow(cells, "again", (storage) => ({ ...storage, set: (key, value, options) => (left-- > 0 ? storage.set(key, value, options) : new Promise(() => {})) }));
      void again.sync.flush();
      await settle();
      expect([again.frames().sort(), stored(cells).length, again.status() === "saved"]).toEqual([[...SAMPLE].sort(), count, isSaved]);
    }
  });

  it("is not finished without the note, because a deletion can leave the same behind if the storage is full", async () => {
    const cells = await interrupted(1);
    const { value, rev } = cells.cells.get("canvas/index")!;
    const { unwritten, ...old } = JSON.parse(value!);
    expect(unwritten).toEqual(SAMPLE);
    cells.cells.set("canvas/index", { value: JSON.stringify(old), rev });
    const window = await openWindow(cells);
    await window.sync.flush();
    expect([window.frames(), stored(cells)]).toEqual([[], ["canvas/index"]]);
  });

  it("leaves nothing in the page list that could bring an artboard back later", async () => {
    const list = (cells: MemoryCells) => JSON.parse(cells.cells.get("canvas/index")!.value!);
    const cells = new MemoryCells();
    const one = await openWindow(cells, "one");
    await one.sync.flush();
    expect([stored(cells).length, list(cells).unwritten]).toEqual([4, undefined]);
    // The window is gone after the last artboard, and only the note is left.
    const almost = await interrupted(4);
    expect(list(almost).unwritten).toEqual(SAMPLE);
    await (await openWindow(almost)).sync.flush();
    expect(list(almost).unwritten).toBeUndefined();

    one.edit({ op: "rename", nodeId: "demo-mobile", name: "My board" });
    await one.sync.flush();
    one.edit(...remove("demo-mobile"));
    await one.sync.flush();
    // Undo stores the page list before the artboard. A window that opens in between leaves it to the first one.
    const waiting: (() => void)[] = [];
    const set = one.sync.storage.set;
    (one.sync.storage as { set: typeof set }).set = async (key, value, options) => {
      if (key === "canvas/frame/demo-mobile") await new Promise<void>((resolve) => void waiting.push(resolve));
      return set(key, value, options);
    };
    one.editor.undo();
    void one.sync.flush();
    await settle();
    expect([list(cells).pages[0].frameIds.includes("demo-mobile"), list(cells).unwritten, waiting.length]).toEqual([true, undefined, 1]);
    const two = await openWindow(cells, "two");
    expect(two.frames().sort()).toEqual(["demo-hero", "demo-pricing"]);
    for (const go of waiting) go();
    for (let i = 0; i < 3; i += 1) for (const { sync } of [one, two]) await sync.flush();
    for (const { editor } of [one, two, await openWindow(cells)]) expect([editor.state.doc.nodes["demo-mobile"]!.name, editor.state.conflicts]).toEqual(["My board", []]);
  });

  it.each(["of the first save", "after an undo"])("does not bring back artboards whose deletion came only half way, because the storage was full (list %s)", async (kind) => {
    const cells = new MemoryCells();
    let isFull = false;
    const one = await openWindow(cells, "one", (storage) => ({ ...storage, set: (key, value, options) => (isFull && key === "canvas/index" ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)) }));
    await one.sync.flush();
    if (kind === "after an undo") {
      one.edit(...remove("demo-mobile"));
      await one.sync.flush();
      one.editor.undo();
      await one.sync.flush();
    }
    isFull = true;
    one.edit(...remove(...SAMPLE));
    await one.sync.flush();
    expect([stored(cells), one.status()]).toEqual([["canvas/index"], "error"]);
    const two = await openWindow(cells, "two");
    expect(two.frames()).toEqual([]);
    isFull = false;
    for (let i = 0; i < 3; i += 1) for (const { sync } of [one, two]) await sync.flush();
    expect([(await openWindow(cells)).frames(), stored(cells)]).toEqual([[], ["canvas/index"]]);
  });

  it.each([2, 3, 4])("does not bring back artboards that are deleted while the storage is full and the note is still there (after %i writes)", async (count) => {
    for (const isFullAtOnce of [true, false]) {
      const cells = await interrupted(count);
      let isFull = isFullAtOnce;
      const one = await openWindow(cells, "one", (storage) => ({ ...storage, set: (key, value, options) => (isFull && key === "canvas/index" ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)) }));
      isFull = true;
      one.edit(...remove(...SAMPLE));
      await one.sync.flush();
      const two = await openWindow(cells, "two");
      isFull = false;
      for (let i = 0; i < 4; i += 1) for (const { sync } of [one, two]) await sync.flush();
      for (const { frames, status } of [one, two, await openWindow(cells)]) expect([frames(), status()]).toEqual([[], "saved"]);
      expect(stored(cells)).toEqual(["canvas/index"]);
    }
  });

  it("never notes an artboard again that was deleted before it was stored", async () => {
    const cells = new MemoryCells();
    const waiting: (() => void)[] = [];
    let isSlow = false;
    const one = await openWindow(cells, "one", (storage) => ({ ...storage, async set(key, value, options) {
      if (isSlow && key === "canvas/frame/demo-mobile") await new Promise<void>((resolve) => void waiting.push(resolve));
      return storage.set(key, value, options);
    } }));
    one.edit({ op: "rename", nodeId: "demo-mobile", name: "My board" });
    one.edit(...remove("demo-mobile"));
    await one.sync.flush();
    expect([one.status(), JSON.parse(cells.cells.get("canvas/index")!.value!).unwritten]).toEqual(["saved", undefined]);
    isSlow = true;
    one.editor.undo();
    void one.sync.flush();
    await settle();
    expect([waiting.length, JSON.parse(cells.cells.get("canvas/index")!.value!).unwritten]).toEqual([1, undefined]);
    const two = await openWindow(cells, "two");
    for (const go of waiting) go();
    for (let i = 0; i < 3; i += 1) for (const { sync } of [one, two]) await sync.flush();
    for (const { editor } of [one, two, await openWindow(cells)]) expect([editor.state.doc.nodes["demo-mobile"]!.name, editor.state.conflicts]).toEqual(["My board", []]);
  });

  it("is not finished a second time if the page list has become what it was at first", async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const cells = new MemoryCells();
      const windows = [await openWindow(cells, "one")];
      await windows[0]!.sync.flush();
      windows.push(await openWindow(cells, "two"));
      const [one, two] = windows as [(typeof windows)[0], (typeof windows)[0]];
      const first = JSON.parse(cells.cells.get("canvas/index")!.value!);
      two.editor.renamePage(two.editor.state.pageId, "Draft");
      await two.sync.flush();
      await settle();
      // At the same moment one person takes the name back and another one deletes an artboard.
      one.edit(...remove("demo-mobile"));
      two.editor.undo();
      await Promise.all(order.map((i) => windows[i]!.sync.flush()));
      for (let i = 0; i < 4; i += 1) for (const { sync } of windows) await sync.flush();
      const { pages } = JSON.parse(cells.cells.get("canvas/index")!.value!);
      expect([(await openWindow(cells)).frames().sort(), stored(cells).includes("canvas/frame/demo-mobile")], JSON.stringify([first.pages, pages])).toEqual([["demo-hero", "demo-pricing"], false]);
    }
  });

  it("leaves the sample design also if the first save had an artboard of somebody's own in it", async () => {
    const cells = new MemoryCells();
    let left = 1;
    const first = await openWindow(cells, "first", (storage) => ({ ...storage, set: (key, value, options) => (left-- > 0 ? storage.set(key, value, options) : new Promise(() => {})) }));
    first.edit({ op: "insert", parentId: first.editor.state.pageId, node: { id: "own", tag: "div" } });
    expect(first.status()).not.toBe("saved");
    void first.sync.flush();
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    expect(stored(cells)).toEqual(["canvas/index"]);
    expect((await openWindow(cells)).frames().sort()).toEqual([...SAMPLE].sort());
  });

  it("leaves the sample design if two windows began at the same moment and both are gone", async () => {
    const cells = new MemoryCells();
    const windows = [];
    for (const name of ["one", "two"]) {
      let left = name === "one" ? 1 : 2;
      windows.push(await openWindow(cells, name, (storage) => ({ ...storage, set: (key, value, options) => (left-- > 0 ? storage.set(key, value, options) : new Promise(() => {})) })));
    }
    windows[1]!.edit({ op: "insert", parentId: windows[1]!.editor.state.pageId, node: { id: "own", tag: "div" } });
    for (const { sync } of windows) {
      void sync.flush();
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
    }
    expect([stored(cells), cells.cells.get("canvas/index")!.rev]).toEqual([["canvas/index"], 2]);
    expect((await openWindow(cells)).frames().sort()).toEqual([...SAMPLE].sort());
  });

  it("does not bring back artboards that the person has deleted, however far that deletion came", async () => {
    for (const ids of [["demo-hero"], SAMPLE]) {
      const cells = new MemoryCells();
      const one = await openWindow(cells);
      await one.sync.flush();
      const states: MemoryCells[] = [];
      cells.listeners.add(() => {
        const copy = new MemoryCells();
        for (const [key, cell] of cells.cells) copy.cells.set(key, { ...cell });
        states.push(copy);
      });
      one.edit(...remove(...ids));
      await one.sync.flush();
      expect(states.length).toBeGreaterThan(ids.length);
      for (const state of [...states, cells]) expect((await openWindow(state)).frames().sort()).toEqual(SAMPLE.filter((id) => !ids.includes(id)).sort());
    }
  });

  it("does not bring back an artboard of an unfinished save that the person deletes before it is stored", async () => {
    const cells = await interrupted(1);
    const one = await openWindow(cells);
    one.edit(...remove("demo-hero"));
    await one.sync.flush();
    expect((await openWindow(cells)).frames().sort()).toEqual(["demo-mobile", "demo-pricing"]);
    one.edit(...remove("demo-mobile", "demo-pricing"));
    await one.sync.flush();
    expect((await openWindow(cells)).frames()).toEqual([]);
    expect(one.status()).toBe("saved");
  });

  it.each([1, 2, 3])("does not bring back an artboard that one of two later windows deletes, whatever the other one does (%i of 4 records)", async (count) => {
    for (const edit of ["artboard", "page list", "both"]) {
      const cells = await interrupted(count);
      const [one, two] = await Promise.all([openWindow(cells, "one"), openWindow(cells, "two")]);
      one.edit(...remove("demo-mobile"));
      await one.sync.flush();
      if (edit !== "artboard") two.editor.renamePage(two.editor.state.pageId, "Renamed");
      if (edit !== "page list") two.edit({ op: "rename", nodeId: "demo-pricing", name: "Prices" });
      for (let i = 0; i < 3; i += 1) for (const { sync } of [two, one]) await sync.flush();
      const last = await openWindow(cells);
      for (const { frames, editor } of [one, two, last]) expect([frames().sort(), editor.state.conflicts], edit).toEqual([["demo-hero", "demo-pricing"], []]);
      if (edit !== "artboard") expect(last.editor.state.doc.pages[0]!.name).toBe("Renamed");
      if (edit !== "page list") expect(last.editor.state.doc.nodes["demo-pricing"]!.name).toBe("Prices");
    }
  });

  it("does not bring back an artboard that one window deletes while another one changes the page list", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openWindow(cells, "one"), await openWindow(cells, "two")];
    for (let i = 0; i < 3; i += 1) for (const { sync } of [one, two]) await sync.flush();
    one.edit(...remove("demo-hero"));
    two.edit({ op: "insert", parentId: two.editor.state.pageId, node: { id: "fresh", tag: "div" } });
    await Promise.all([one.sync.flush(), two.sync.flush()]);
    for (let i = 0; i < 3; i += 1) for (const { sync } of [one, two]) await sync.flush();
    expect((await openWindow(cells)).frames().sort()).toEqual(["demo-mobile", "demo-pricing", "fresh"]);
  });

  it("loses nothing if a window of an older version works on the list in between", async () => {
    for (const isFirst of [true, false]) {
      const cells = await interrupted(1);
      const older = await openOlder(cells);
      expect([older.frames(), older.status(), stored(cells)]).toEqual([[], "saved", ["canvas/index"]]);
      if (!isFirst) expect((await openWindow(cells)).frames().sort()).toEqual([...SAMPLE].sort());
      older.edit({ op: "insert", parentId: older.editor.state.pageId, node: { id: "own", tag: "div" } });
      await older.sync.flush();
      expect((await openWindow(cells)).frames().sort(), "as it left the page").toEqual(isFirst ? ["own"] : [...SAMPLE, "own"].sort());
    }

    for (const ids of [["demo-hero"], SAMPLE]) {
      const cells = new MemoryCells();
      await (await openWindow(cells)).sync.flush();
      const older = await openOlder(cells);
      expect(older.frames().sort()).toEqual([...SAMPLE].sort());
      older.edit(...remove(...ids));
      await older.sync.flush();
      expect((await openWindow(cells)).frames().sort(), "what it deleted stays deleted").toEqual(SAMPLE.filter((id) => !ids.includes(id)).sort());
    }
  });

  interface Overlap {
    /** The window whose writes go on first in each step. */
    readonly order: readonly ("first" | "second")[];
    /** The window with the edit, and the step in which it comes. At -1 it comes before the first save. */
    readonly who: "first" | "second";
    readonly when: number;
    /** GOAT keeps the losing version by itself and says where. */
    readonly isKept: boolean;
  }
  /** Two windows that write the artboards at the same time. Each write waits before it is carried out, and its answer once more. */
  async function overlap({ order, who, when, isKept }: Overlap, edit: (editor: Editor) => void) {
    const cells = new MemoryCells();
    const waiting = { first: [] as (() => void)[], second: [] as (() => void)[] };
    const slow = (name: "first" | "second") => (storage: CanvasStorage): CanvasStorage => ({ ...storage, async set(key, value, options) {
      if (!key.startsWith("canvas/frame/")) return storage.set(key, value, options);
      const wait = () => new Promise<void>((resolve) => void waiting[name].push(resolve));
      await wait();
      try {
        return await storage.set(key, value, options);
      } catch (error) {
        const conflictKey = `conflict/${key}/${1000 + cells.cells.size}`;
        if (!isKept) throw error;
        await storage.set(conflictKey, value);
        throw Object.assign(new Error("conflict"), { conflictKey });
      } finally {
        await wait();
      }
    } });
    const other: LayerPatchOp = { op: "update_style", nodeId: "demo-hero", styles: { color: "#123456" } };
    const first = await openWindow(cells, "first", slow("first"));
    if (who === "second") first.edit(other);
    else if (when === -1) edit(first.editor);
    void first.sync.flush();
    await settle();
    const windows = { first, second: await openWindow(cells, "second", slow("second")) };
    if (who === "first" && when > -1) windows.second.edit(other);
    for (let step = 0; step < 24; step += 1) {
      if (step === when) edit(windows[who].editor);
      for (const name of order) {
        void windows[name].sync.flush();
        for (const go of waiting[name].splice(0)) go();
        await settle();
      }
    }
    return { ...windows, cells, last: await openWindow(cells) };
  }

  it.each([["first", "second"], ["second", "first"]] as const)("loses no edit if a window is still at its first save while the next one finishes it (%s before %s)", async (...order) => {
    const edits: [string, LayerPatchOp, (doc: Pick<CanvasDoc, "nodes" | "frames">) => boolean][] = [
      ["a name", { op: "rename", nodeId: "demo-hero", name: "My hero" }, ({ nodes }) => nodes["demo-hero"]?.name === "My hero"],
      ["a new layer", { op: "insert", parentId: "demo-hero", node: { id: "mine", tag: "p", text: "Mine" } }, ({ nodes }) => nodes.mine !== undefined],
      ["a size", { op: "update_style", nodeId: "demo-hero", styles: { width: "777px" } }, ({ frames }) => frames["demo-hero"]?.width === 777],
    ];
    for (const [what, op, isIn] of edits) for (const who of ["first", "second"] as const) for (const when of who === "first" ? [-1, 0, 1, 2, 3] : [0, 1, 2, 3]) for (const isKept of [false, true]) {
      const { first, second, cells, last } = await overlap({ order, who, when, isKept }, (editor) => editor.edit([op], "Edit"));
      const copies = [...cells.cells].filter(([key, { value }]) => key.startsWith("conflict/") && value !== null).map(([, { value }]) => parseFrame(value!)!);
      const label = `${what} in the ${who} window at step ${when}${isKept ? ", GOAT keeps a copy" : ""}`;
      expect(isIn(last.editor.state.doc) || copies.some(({ frame, nodes }) => isIn({ nodes, frames: { [frame.id]: frame } })), label).toBe(true);
      for (const { frames, editor, status } of [first, second]) expect([frames().sort(), isIn(editor.state.doc), status()], label).toEqual([[...SAMPLE].sort(), isIn(last.editor.state.doc), "saved"]);
    }
  });

  it("writes over nothing in an old GOAT, which knows no revisions and tells of no change", async () => {
    const old = (storage: CanvasStorage): CanvasStorage => ({ ...storage, optimistic: false, onChange: () => () => {}, set: (key, value) => storage.set(key, value), delete: (key) => storage.delete(key) });
    const unfinished = await interrupted(1);
    const alone = await openWindow(unfinished, "alone", old);
    alone.editor.renamePage(alone.editor.state.pageId, "Renamed");
    await alone.sync.flush();
    expect((await openWindow(unfinished, "alone", old)).frames().sort()).toEqual([...SAMPLE].sort());

    const cells = new MemoryCells();
    const waiting: (() => void)[] = [];
    const first = await openWindow(cells, "first", (storage) => ({ ...old(storage), async set(key, value) {
      if (key !== "canvas/index") await new Promise<void>((resolve) => void waiting.push(resolve));
      return storage.set(key, value);
    } }));
    first.edit({ op: "rename", nodeId: "demo-hero", name: "My hero" });
    const saving = first.sync.flush();
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    const second = await openWindow(cells, "second", old);
    expect(second.frames(), "the list is the one of a first visit").toHaveLength(3);
    for (let i = 0; i < 3; i += 1) for (const go of waiting.splice(0)) {
      go();
      for (let k = 0; k < 50; k += 1) await Promise.resolve();
    }
    await saving;
    second.editor.renamePage(second.editor.state.pageId, "Renamed");
    await second.sync.flush();
    expect((await openWindow(cells, "last", old)).editor.state.doc.nodes["demo-hero"]!.name).toBe("My hero");
    // A window that does not hear of a deletion writes its old list again. The artboard is gone all the same.
    const [one, two] = [await openWindow(cells, "one", old), await openWindow(cells, "two", old)];
    one.edit(...remove("demo-mobile"));
    await one.sync.flush();
    two.editor.renamePage(two.editor.state.pageId, "Again");
    await two.sync.flush();
    expect((await openWindow(cells, "last", old)).frames().sort()).toEqual(["demo-hero", "demo-pricing"]);
  });

  it("stores a page list as soon as it fits without the artboards that were still to be stored", async () => {
    const cells = await interrupted(1);
    const limit = cells.cells.get("canvas/index")!.value!.length - 20;
    const window = await openWindow(cells, "window", (storage) => ({ ...storage, set: (key, value, options) => (key === "canvas/index" && value.length > limit ? Promise.reject(new Error("value_too_large")) : storage.set(key, value, options)) }));
    window.editor.renamePage("page-1", "Page 2");
    window.edit(...SAMPLE.map((nodeId): LayerPatchOp => ({ op: "rename", nodeId, name: "New" })));
    for (let i = 0; i < 3; i += 1) await window.sync.flush();
    expect([window.status(), (await openWindow(cells)).editor.state.doc.pages[0]!.name]).toEqual(["saved", "Page 2"]);
  });

  it("leaves an artboard alone that is stored but cannot be read, and one that is not in the sample", async () => {
    const broken = await interrupted(2);
    broken.cells.set("canvas/frame/demo-hero", { value: "{broken", rev: 2 });
    expect((await openWindow(broken)).frames().sort()).toEqual(["demo-mobile", "demo-pricing"]);
    expect(broken.cells.get("canvas/frame/demo-hero")).toEqual({ value: "{broken", rev: 2 });
    const other = await interrupted(2);
    const index = other.cells.get("canvas/index")!;
    other.cells.set("canvas/index", { ...index, value: index.value!.replaceAll("demo-mobile", "other") });
    expect((await openWindow(other)).frames().sort()).toEqual(["demo-hero", "demo-pricing"]);
  });
});
