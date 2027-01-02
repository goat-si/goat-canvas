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

  it.each([["the other one", true], ["whoever has moved it", false]])("the deletion of a layer in a former instance that went to another artboard, if %s saves first", async (_who, isOtherFirst) => {
    const { cells, mine, other } = await two(busyDoc);
    const { id } = Object.values(mine.editor.state.doc.nodes).find(({ instanceOf, parentId }) => instanceOf === "card" && parentId === "hero")!;
    const label = Object.values(mine.editor.state.doc.nodes).find(({ sourceId, parentId }) => sourceId === "label" && parentId === id)!.id;
    other.editor.edit([text("title", "Theirs")], "Theirs");
    mine.editor.edit([{ op: "detach_instance", nodeId: id }, { op: "move", nodeId: id, parentId: "third" }, { op: "delete", nodeId: label }], "Mine");
    await settle(...(isOtherFirst ? [other, mine] : [mine, other]));
    const fresh = await openPage(cells, "fresh");
    const shown = [Object.keys(fresh.editor.state.doc.nodes), ...copiesIn(cells).map((key) => stored(cells, key).nodes.map((node: { id: string }) => node.id) as string[])];
    expect(shown.some((layers) => layers.includes(id) && !layers.includes(label)), "the document or a copy shows the card without it").toBe(true);
  });

  it("the deletion of a layer in a group that is on its way to another artboard, if someone else has saved the old one first", async () => {
    const { cells, mine, other } = await two(busyDoc);
    other.editor.edit([text("title", "Theirs")], "Theirs");
    mine.editor.edit([{ op: "move", nodeId: "row", parentId: "side" }], "Move");
    mine.editor.edit([{ op: "delete", nodeId: "c" }], "Delete");
    await settle(other, mine);
    const fresh = await openPage(cells, "fresh");
    const shown = [Object.keys(fresh.editor.state.doc.nodes), ...copiesIn(cells).map((key) => stored(cells, key).nodes.map((node: { id: string }) => node.id) as string[])];
    expect(shown.some((layers) => layers.includes("row") && !layers.includes("c")), "the document or a copy shows the group without it").toBe(true);
  });

  it("the deletion of a layer in a group that is on its way to another artboard, after a conflict about the old one is settled", async () => {
    let isFull = true;
    const { cells, mine, other } = await two(busyDoc, (storage) => ({
      ...storage, set: (key, value, options) => (isFull && key === "canvas/frame/side" ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)),
    }));
    other.editor.edit([text("title", "Theirs")], "Theirs");
    mine.editor.edit([{ op: "move", nodeId: "row", parentId: "side" }], "Move");
    await settle(other, mine);
    // The old artboard is as it is stored now, and the new one waits.
    mine.editor.edit([{ op: "delete", nodeId: "c" }], "Delete");
    other.editor.edit([text("title", "Theirs again")], "Theirs");
    await settle(other, mine);
    isFull = false;
    await settle(mine);
    await vi.advanceTimersByTimeAsync(20_000);
    const fresh = await openPage(cells, "fresh");
    const shown = [Object.keys(fresh.editor.state.doc.nodes), ...copiesIn(cells).map((key) => stored(cells, key).nodes.map((node: { id: string }) => node.id) as string[])];
    expect(shown.some((layers) => layers.includes("row") && !layers.includes("c")), "the document or a copy shows the group without it").toBe(true);
    expect(mine.editor.state.status).toEqual({ state: "saved" });
  });

  it("the place of a layer that two people have moved at the same moment, although it is deleted at the other place before both have heard of it", async () => {
    const cells = new MemoryCells();
    const late = (ms: number) => (storage: CanvasStorage): CanvasStorage => ({ ...storage, onChange: (callback) => storage.onChange((event) => void setTimeout(() => callback(event), ms)) });
    const [first, second, third] = [await openPage(cells, "first", late(5000), busyDoc), await openPage(cells, "second", late(1000)), await openPage(cells, "third")];
    first.editor.edit([{ op: "move", nodeId: "note", parentId: "side" }], "First");
    second.editor.edit([{ op: "move", nodeId: "note", parentId: "row" }], "Second");
    await finish(first.sync.flush());
    await finish(second.sync.flush());
    await vi.advanceTimersByTimeAsync(100);
    expect(third.editor.state.doc.nodes.note!.parentId).toBe("row");
    third.editor.edit([{ op: "delete", nodeId: "row" }], "Third");
    await finish(third.sync.flush());
    await vi.advanceTimersByTimeAsync(20_000);
    const places = copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "note")?.parentId);
    expect(places).toContain("side");
  });

  it.each([["has not stored that yet", false], ["has stored that already", true]])("the place that a person has given a layer in its list, if someone else takes it to another artboard at the same moment, and the person %s", async (_when, isStored) => {
    const late = (storage: CanvasStorage): CanvasStorage => ({ ...storage, onChange: (callback) => storage.onChange((event) => void setTimeout(() => callback(event), 1000)) });
    const cells = new MemoryCells();
    const [other, mine] = [await openPage(cells, "other", isStored ? late : undefined, busyDoc), await openPage(cells, "mine")];
    const reorder = () => mine.editor.edit([{ op: "move", nodeId: "a", parentId: "row", index: 3 }], "Mine");
    if (isStored) {
      other.editor.edit([{ op: "move", nodeId: "a", parentId: "side" }], "Theirs");
      reorder();
      await settle(mine, other);
    } else {
      // The new artboard is heard of first.
      const send = other.storage.set;
      other.storage.set = async (key, ...rest) => {
        const reply = await send(key, ...rest);
        if (key === "canvas/frame/side") {
          reorder();
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return reply;
      };
      other.editor.edit([{ op: "move", nodeId: "a", parentId: "side" }], "Theirs");
      await settle(other, mine);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    const fresh = await openPage(cells, "fresh");
    expect(fresh.editor.state.doc.nodes.a!.parentId).toBe("side");
    const lists = copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "row")?.children);
    expect(lists).toContainEqual(["b", "c", "d", "a"]);
  });

  it("the place of a layer that was taken out of a group right before someone moved that group, although a third window hears of the group first", async () => {
    let isLate = false;
    const { cells, mine, other } = await two(busyDoc, (storage) => ({
      ...storage, onChange: (callback) => storage.onChange((event) => void (isLate && event.key === "canvas/frame/hero" ? setTimeout(() => callback(event), 5000) : callback(event))),
    }));
    // Of two places with the same count, the artboard with the smaller ID shows the layer.
    await finish(other.byHand([{ op: "insert", parentId: "page-1", node: { id: "first", tag: "div" } }]));
    await vi.advanceTimersByTimeAsync(2000);
    isLate = true;
    other.editor.edit([{ op: "move", nodeId: "c", parentId: "inner" }], "Theirs");
    await finish(other.sync.flush());
    other.editor.edit([{ op: "move", nodeId: "row", parentId: "first" }], "Theirs");
    // With an unsaved edit here, this window takes the group over as it knows it, with the layer still in it.
    mine.editor.edit([style("title", { color: "#ff0000" })], "Mine");
    await finish(other.sync.flush());
    await vi.advanceTimersByTimeAsync(1000);
    await settle(mine);
    const fresh = await openPage(cells, "fresh");
    expect([fresh, mine, other].map(({ editor }) => editor.state.doc.nodes.c!.parentId)).toEqual(["inner", "inner", "inner"]);
  });

  it("the same picture in every window when a layer becomes a component while someone moves it into another one", async () => {
    const { cells, mine, other } = await two(busyDoc);
    mine.editor.edit([{ op: "create_component", nodeId: "box" }], "Mine");
    other.editor.edit([{ op: "move", nodeId: "box", parentId: "card" }], "Theirs");
    await settle(other, mine);
    const fresh = await openPage(cells, "fresh");
    expect([fresh, mine, other].map(({ editor }) => [editor.state.doc.nodes.box!.parentId, editor.state.doc.nodes.box!.component])).toEqual(Array(3).fill(["card", undefined]));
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

  it.each(["Escape", "typing back"])("lead back to the text of an agent that was stored just before them with %s", async (how) => {
    const slow = (storage: CanvasStorage): CanvasStorage => ({
      ...storage, set: async (key, value, options) => {
        if (key === "canvas/frame/hero") await new Promise((resolve) => setTimeout(resolve, 40));
        return storage.set(key, value, options);
      },
    });
    const { cells, mine, other } = await two(undefined, slow);
    const open = typeInto(mine, "title");
    open.write("Draft");
    open.hide();
    const saving = mine.sync.flush();
    await vi.advanceTimersByTimeAsync(1);
    expect(await finish(other.patch([text("title", "Agent")]))).toMatchObject({ ok: true });
    await finish(saving);
    await settle(mine);
    expect(layersIn(cells).get("title").text).toBe("Draft");
    if (how === "Escape") open.escape();
    else {
      open.write("Hello");
      open.finish();
    }
    await settle(mine);
    expect([layersIn(cells).get("title").text, copiesIn(cells)]).toEqual(["Agent", []]);
    mine.editor.undo();
    await settle(mine);
    expect(layersIn(cells).get("title").text, "the draft is one step back").toBe("Draft");
  });
});

describe("finished words in a layer whose name follows its text", () => {
  it.each<[string, LayerPatchOp, string, string]>([
    ["a style elsewhere", style("title", { color: "#ff0000" }), "Written", "Plain"],
    ["the same text", text("p", "Agent"), "Written", "Agent"],
    ["the name", { op: "rename", nodeId: "p", name: "Intro" }, "Intro", "Plain"],
  ])("go on top of what an agent stores before they are saved, if that is %s", async (_what, op, name, before) => {
    const { cells, mine, other } = await two();
    await finish(other.byHand([{ op: "insert", parentId: "hero", node: { id: "p", tag: "p", text: "Plain" } }]));
    await vi.advanceTimersByTimeAsync(2000);
    const open = typeInto(mine, "p");
    open.write("Written");
    open.finish();
    expect(await finish(other.patch([op]))).toMatchObject({ ok: true });
    await settle(mine);
    expect([layersIn(cells).get("p").text, layersIn(cells).get("p").name, copiesIn(cells)]).toEqual(["Written", name, []]);
    mine.editor.undo();
    await settle(mine);
    expect([layersIn(cells).get("p").text, layersIn(cells).get("p").name]).toEqual([before, name === "Intro" ? "Intro" : before]);
  });

  it("make a copy if another person has finished other words there first", async () => {
    const { cells, mine, other } = await two();
    await finish(other.byHand([{ op: "insert", parentId: "hero", node: { id: "p", tag: "p", text: "Plain" } }]));
    await vi.advanceTimersByTimeAsync(2000);
    mine.editor.edit([text("p", "Mine")], "Mine");
    other.editor.edit([text("p", "Theirs")], "Theirs");
    await settle(other, mine);
    expect([layersIn(cells).get("p").text, copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "p").text)]).toEqual(["Theirs", ["Mine"]]);
  });
});

describe("a page that goes away while someone types in a layer", () => {
  it.each<[string, LayerPatchOp]>([
    ["deleted", { op: "delete", nodeId: "a" }], ["moved to another artboard", { op: "move", nodeId: "a", parentId: "side" }], ["in a group that is hidden", { op: "toggle", nodeId: "row", hidden: true }],
    ["in an artboard that is deleted", { op: "delete", nodeId: "hero" }],
  ])("leaves one copy with the words, if the layer is %s elsewhere and only the last save finds that out", async (_how, op) => {
    for (const delay of [0, 500]) {
      const { cells, mine, other } = await two(undefined, (storage) => ({ ...storage, onChange: (callback) => storage.onChange((event) => void setTimeout(() => callback(event), delay)) }));
      const open = typeInto(mine, "a");
      open.write("Final words");
      other.editor.edit([op], "Theirs");
      const saving = other.sync.flush();
      // The notice is on its way when the page begins to go away.
      for (let i = 0; i < 100 && ![...cells.cells].some(([key, { rev }]) => key.startsWith("canvas/frame/") && rev > 1); i += 1) await Promise.resolve();
      for (let i = 0; i < 2; i += 1) {
        open.leave();
        void mine.sync.flush(true);
      }
      await vi.advanceTimersByTimeAsync(200);
      mine.sync.stop();
      await saving;
      const words = [...cells.cells].filter(([key, { value }]) => /^(canvas\/frame|conflict)\//.test(key) && value?.includes("Final words"));
      expect(words, `notice after ${delay} ms`).toHaveLength(1);
    }
  });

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

it("an edit of a layer that came back without the earlier ones does not pass for one of them", async () => {
  const cells = new MemoryCells();
  let isDeaf = false;
  // Ben hears late that the artboard is gone, and Cy has missed everything that Ann has done in it.
  const without = (drop: (op: string) => boolean) => (storage: CanvasStorage): CanvasStorage => ({ ...storage, onChange: (callback) => storage.onChange((event) => void (drop(event.op) || callback(event))) });
  const ann = await openPage(cells, "ann");
  const ben = await openPage(cells, "ben", without((op) => op === "delete"));
  const cy = await openPage(cells, "cy", without(() => isDeaf));
  const note = (title: string) => [{ op: "update_attrs", nodeId: "title", attrs: { title } }] as const;
  isDeaf = true;
  for (const words of ["first", "second"]) {
    ann.editor.edit(note(words), "Ann");
    await finish(ann.sync.flush());
  }
  await vi.advanceTimersByTimeAsync(3000);
  expect(ben.editor.state.doc.nodes.title!.attrs.title).toBe("second");
  ann.editor.edit([{ op: "delete", nodeId: "hero" }], "Ann");
  await finish(ann.sync.flush());
  cy.editor.edit([{ op: "move", nodeId: "title", parentId: "side" }], "Cy");
  await finish(cy.sync.flush());
  await vi.advanceTimersByTimeAsync(3000);
  expect(ann.editor.state.doc.nodes.title).toMatchObject({ parentId: "side" });
  expect(ann.editor.state.doc.nodes.title!.attrs.title).toBeUndefined();
  ann.editor.edit(note("by Ann"), "Ann");
  ben.editor.edit(note("by Ben"), "Ben");
  await finish(ann.sync.flush());
  await finish(ben.sync.flush());
  await vi.advanceTimersByTimeAsync(5000);
  const everything = [...cells.cells.values()].map(({ value }) => value ?? "").join();
  for (const words of ["by Ann", "by Ben"]) expect(everything).toContain(words);
});
