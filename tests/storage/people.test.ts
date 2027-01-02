import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { saveStatusOf } from "../../src/state/editor.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { serializeFrame } from "../../src/core/records.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { busyDoc } from "../facts.ts";
import { copiesIn, finish, layersIn, openPage, type Page, stored, typeInto } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const style = (nodeId: string, styles: Record<string, string>): LayerPatchOp => ({ op: "update_style", nodeId, styles });
const text = (nodeId: string, value: string): LayerPatchOp => ({ op: "update_text", nodeId, text: value });
const two = async (seed?: typeof busyDoc, change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage) => {
  const cells = new MemoryCells();
  return { cells, other: await openPage(cells, "other", undefined, seed), mine: await openPage(cells, "mine", change, seed) };
};
const settle = async (...pages: Page[]) => {
  for (const { sync } of pages) await finish(sync.flush());
  await vi.advanceTimersByTimeAsync(10_000);
};

describe("what a person has done while someone else worked in the same artboard is kept", () => {
  it("the new place of an artboard that is an instance", async () => {
    const { cells, mine, other } = await two();
    await finish(mine.byHand([{ op: "create_component", nodeId: "hero" }, { op: "instantiate_component", nodeId: "hero", parentId: "page-1" }]));
    await vi.advanceTimersByTimeAsync(2000);
    const { id } = Object.values(mine.editor.state.doc.nodes).find(({ instanceOf }) => instanceOf === "hero")!;
    other.editor.edit([style(id, { color: "#ff0000" })], "Theirs");
    mine.editor.edit([style(id, { left: "1234px", top: "77px" })], "Mine");
    await settle(other, mine);
    const places = ["canvas/frame/" + id, ...copiesIn(cells)].map((key) => stored(cells, key).frame).map(({ x, y }) => [x, y]);
    expect(places).toContainEqual([1234, 77]);
  });

  it("the deletion of a layer in a former instance that went to another artboard", async () => {
    const { cells, mine, other } = await two(busyDoc);
    const { id } = Object.values(mine.editor.state.doc.nodes).find(({ instanceOf, parentId }) => instanceOf === "card" && parentId === "hero")!;
    const label = Object.values(mine.editor.state.doc.nodes).find(({ sourceId, parentId }) => sourceId === "label" && parentId === id)!.id;
    other.editor.edit([text("title", "Theirs")], "Theirs");
    mine.editor.edit([{ op: "detach_instance", nodeId: id }, { op: "move", nodeId: id, parentId: "third" }, { op: "delete", nodeId: label }], "Mine");
    await settle(other, mine);
    const fresh = await openPage(cells, "fresh");
    const copies = copiesIn(cells).map((key) => stored(cells, key).nodes.map((node: { id: string }) => node.id) as string[]);
    expect(!fresh.editor.state.doc.nodes[label] || copies.some((layers) => !layers.includes(label)), "the layer is gone, or a copy is without it").toBe(true);
  });

  it("the place of a layer that someone else has moved as well, if that is heard of too late", async () => {
    let isLate = false;
    let isFull = false;
    // The artboard that lost the layer is heard of at once, and the one that got it only after the save here, which has to wait as well.
    const { cells, mine, other } = await two(busyDoc, (storage) => ({
      ...storage, onChange: (callback) => storage.onChange((event) => void (isLate && event.key === "canvas/frame/hero" ? setTimeout(() => callback(event), 30_000) : callback(event))),
      set: (key, value, options) => (isFull && key === "canvas/frame/third" ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)),
    }));
    await finish(other.byHand([{ op: "insert", parentId: "side", node: { id: "x", tag: "p", text: "Moved twice" } }]));
    await vi.advanceTimersByTimeAsync(2000);
    [isLate, isFull] = [true, true];
    mine.editor.edit([{ op: "move", nodeId: "x", parentId: "third" }], "Mine");
    other.editor.edit([{ op: "move", nodeId: "x", parentId: "hero" }], "Theirs");
    await settle(other, mine);
    isFull = false;
    await settle(mine);
    await vi.advanceTimersByTimeAsync(40_000);
    const fresh = await openPage(cells, "fresh");
    const places = [fresh.editor.state.doc.nodes.x!.parentId, ...copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "x")?.parentId)];
    expect(places.sort()).toEqual(["hero", "third"]);
  });

  it("the place of a layer in a group that someone else moves at the same moment, together with that layer", async () => {
    const { cells, mine } = await two(busyDoc);
    await finish(mine.byHand([{ op: "insert", parentId: "poster", node: { id: "g", tag: "div" } }, { op: "insert", parentId: "side", node: { id: "x", tag: "p", text: "Moved twice" } }]));
    await vi.advanceTimersByTimeAsync(2000);
    const before = mine.editor.state.doc;
    await finish(mine.byHand([{ op: "move", nodeId: "x", parentId: "g" }]));
    // Someone who has not heard of that stores the two new places. The artboards that they come from are still to be stored.
    const theirs = applyLayerPatches({ ...before, author: "someoneelse1" }, [{ op: "move", nodeId: "g", parentId: "third" }, { op: "move", nodeId: "x", parentId: "hero" }]).doc;
    for (const id of ["third", "hero"]) {
      const key = `canvas/frame/${id}`;
      await memoryStorage(cells, "someone").set(key, serializeFrame(theirs, id)!, { expectedRev: cells.cells.get(key)!.rev });
      await vi.advanceTimersByTimeAsync(100);
    }
    await settle(mine);
    const copied = copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "x")?.parentId);
    expect([mine.editor.state.doc.nodes.x!.parentId, copied]).toEqual(["hero", ["g"]]);
  });

  it("the deletion of a layer in a group that went to another artboard, although an edit in that group is saved in between", async () => {
    let isLate = false;
    const { cells, mine, other } = await two(busyDoc, (storage) => ({ ...storage, onChange: (callback) => storage.onChange((event) => void (isLate && event.key === "canvas/frame/hero" ? setTimeout(() => callback(event), 30_000) : callback(event))) }));
    await finish(other.byHand([{ op: "insert", parentId: "hero", node: { id: "g", tag: "div", children: [{ id: "k", tag: "p", text: "Goes" }, { id: "t", tag: "p", text: "Stays" }] } }]));
    await vi.advanceTimersByTimeAsync(2000);
    isLate = true;
    mine.editor.edit([text("t", "Mine")], "Mine");
    other.editor.edit([{ op: "move", nodeId: "g", parentId: "side" }, { op: "delete", nodeId: "k" }], "Theirs");
    await finish(other.sync.flush());
    await settle(mine);
    await vi.advanceTimersByTimeAsync(40_000);
    const { nodes } = (await openPage(cells, "fresh")).editor.state.doc;
    expect([nodes.k, nodes.g!.parentId, nodes.t!.text]).toEqual([undefined, "side", "Mine"]);
  });
});

describe("words that were stored while the page was hidden, and joined with someone else's style", () => {
  const start = async () => {
    const { cells, mine, other } = await two();
    const open = typeInto(mine, "title");
    open.write("Draft");
    open.hide();
    other.editor.edit([style("title", { color: "#ff0000" })], "Theirs");
    await settle(other, mine);
    expect(layersIn(cells).get("title")).toMatchObject({ text: "Draft", styles: { color: "#ff0000" } });
    return { cells, mine, open };
  };

  it("are not what the person wants any more after typing back, and the status says so", async () => {
    const { cells, mine, open } = await start();
    open.write("Hello");
    expect(saveStatusOf(mine.editor.state).state).toBe("unsaved");
    open.finish();
    await settle(mine);
    expect(layersIn(cells).get("title")).toMatchObject({ text: "Hello", styles: { color: "#ff0000" } });
    expect(saveStatusOf(mine.editor.state).state).toBe("saved");
  });

  it("go away with Escape, and the style stays", async () => {
    const { cells, mine, open } = await start();
    open.escape();
    await settle(mine);
    expect(layersIn(cells).get("title")).toMatchObject({ text: "Hello", styles: { color: "#ff0000" } });
  });

  it("can be typed on without a copy", async () => {
    const { cells, mine, open } = await start();
    open.write("Draft and more");
    open.finish();
    await settle(mine);
    expect(layersIn(cells).get("title").text).toBe("Draft and more");
    expect(copiesIn(cells)).toEqual([]);
  });
});

describe("a page that goes away while someone types in a layer", () => {
  it.each<[string, LayerPatchOp]>([
    ["deleted", { op: "delete", nodeId: "title" }], ["hidden", { op: "toggle", nodeId: "title", hidden: true }], ["in an artboard that is deleted", { op: "delete", nodeId: "hero" }],
  ])("leaves one copy with the words and with everything else that had to wait, if the layer is %s elsewhere", async (_how, op) => {
    for (const isHiddenFirst of [false, true]) {
      const { cells, mine, other } = await two();
      const open = typeInto(mine, "title");
      open.write("Draft");
      other.editor.edit([op], "Theirs");
      await settle(other);
      mine.editor.edit([style("b", { color: "#00ff00" })], "Mine");
      if (isHiddenFirst) {
        open.hide();
        await settle(mine);
        expect(saveStatusOf(mine.editor.state).state).toBe("unsaved");
      }
      // The browser says it twice, and after that nothing of the page runs any more.
      for (let i = 0; i < 2; i += 1) {
        open.leave();
        void mine.sync.flush(true);
      }
      await vi.advanceTimersByTimeAsync(0);
      mine.sync.stop();
      const copies = copiesIn(cells).map((key) => new Map<string, any>(stored(cells, key).nodes.map((node: { id: string }) => [node.id, node])));
      expect(copies.map((layers) => [layers.get("title").text, layers.get("b").styles.color]), `hidden first: ${isHiddenFirst}`).toEqual([["Draft", "#00ff00"]]);
    }
  });

  it("leaves no second copy if the person stays and finishes the same words", async () => {
    const { cells, mine, other } = await two();
    const open = typeInto(mine, "title");
    open.write("Draft");
    other.editor.edit([{ op: "delete", nodeId: "title" }], "Theirs");
    await settle(other);
    open.leave();
    await settle(mine);
    void mine.sync.flush(true);
    await settle(mine);
    open.finish();
    await settle(mine);
    expect(copiesIn(cells)).toHaveLength(1);
    expect(mine.editor.state.conflicts).toHaveLength(1);
    expect(mine.editor.state.doc.nodes.title).toBeUndefined();
  });
});
