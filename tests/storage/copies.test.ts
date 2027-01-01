import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { busyDoc } from "../facts.ts";
import { copiesIn, finish, layersIn, openPage, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const text = (value: string): LayerPatchOp => ({ op: "update_text", nodeId: "title", text: value });
// A new name cannot be joined with someone else's change, so it goes into a copy.
const rename = (name: string): LayerPatchOp => ({ op: "rename", nodeId: "title", name });
const board = (id: string, words: string): LayerPatchOp => ({ op: "insert", parentId: "page-1", node: { id, tag: "div", children: [{ id: id + "-words", tag: "p", text: words }] } });

describe("a conflict copy", () => {
  it("keeps a first draft that never arrived, if another window has made an artboard with the same ID", async () => {
    const cells = new MemoryCells();
    let fail = true;
    const mine = await openPage(cells, "mine", (storage) => ({ ...storage, async set(key, value, options) {
      if (key === "canvas/frame/shared" && fail) {
        fail = false;
        throw new Error("storage_timeout");
      }
      return storage.set(key, value, options);
    } }));
    const theirs = await openPage(cells, "theirs");
    mine.editor.edit([board("shared", "My first draft")], "New artboard");
    await finish(mine.sync.flush());
    expect(mine.editor.state.status.state).toBe("error");
    expect(await finish(theirs.byHand([board("shared", "Their first draft")]))).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(mine.editor.state.status.state).toBe("saved");
    expect(layersIn(cells, "shared").get("shared-words").text).toBe("Their first draft");
    expect(copiesIn(cells).flatMap((key) => stored(cells, key).nodes.map((node: { text?: string }) => node.text))).toContain("My first draft");
    expect(mine.editor.state.conflicts).toHaveLength(1);
  });

  it("that two windows share stays when one of them discards it, and can be discarded later", async () => {
    const cells = new MemoryCells();
    const [winner, a, b] = [await openPage(cells, "winner"), await openPage(cells, "a"), await openPage(cells, "b")];
    a.editor.edit([rename("Mine")], "A");
    b.editor.edit([rename("Mine")], "B");
    expect(await finish(winner.byHand([text("New text")]))).toEqual({ ok: true });
    await finish(Promise.all([a.sync.flush(), b.sync.flush()]));
    expect(copiesIn(cells)).toHaveLength(1);
    for (const [one, other] of [[a, b], [b, a]] as const) {
      await finish(one.editor.resolveConflict(one.editor.state.conflicts[0]!, "discard"));
      expect(one.editor.state.conflicts).toEqual([]);
      expect(copiesIn(cells)).toHaveLength(1);
      expect(one.editor.state.toasts.filter(({ tone }) => tone === "error")).toEqual([]);
      if (other === b) expect(b.editor.state.conflicts).toHaveLength(1);
    }
    const later = await openPage(cells, "later");
    await finish(later.editor.discoverConflicts());
    await finish(later.editor.resolveConflict(later.editor.state.conflicts[0]!, "discard"));
    expect(copiesIn(cells)).toEqual([]);
  });

  it("stays if another window has taken it over while the answer to its write was lost", async () => {
    const cells = new MemoryCells();
    const winner = await openPage(cells, "winner");
    const b = await openPage(cells, "b", (storage) => ({ ...storage, onChange: () => () => {} }));
    let lose = true;
    let paused = false;
    let editDuringCopy = false;
    const a = await openPage(cells, "a", (storage) => ({
      ...storage,
      async keys(prefix) {
        if (paused && prefix.startsWith("conflict/")) throw new Error("storage_timeout");
        return storage.keys(prefix);
      },
      async set(key, value, options) {
        if (paused && key.startsWith("conflict/")) throw new Error("storage_timeout");
        const result = await storage.set(key, value, options);
        if (lose && key.startsWith("conflict/")) {
          lose = false;
          paused = true;
          throw new Error("storage_timeout");
        }
        return result;
      },
      async getWithRev(key) {
        const there = await storage.getWithRev(key);
        if (editDuringCopy && there && key.startsWith("conflict/")) {
          editDuringCopy = false;
          a.editor.edit([rename("Another draft")], "Edit while recovering");
        }
        return there;
      },
    }));
    a.editor.edit([rename("Mine")], "A");
    b.editor.edit([rename("Mine")], "B");
    expect(await finish(winner.byHand([text("New text")]))).toEqual({ ok: true });
    await finish(a.sync.flush());
    expect(a.editor.state.status.state).toBe("error");
    await finish(b.sync.flush());
    const notice = b.editor.state.conflicts[0]!;
    expect(copiesIn(cells)).toContain(notice.copyKey);
    paused = false;
    editDuringCopy = true;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(editDuringCopy).toBe(false);
    expect(a.editor.state.status.state).toBe("saved");
    expect(copiesIn(cells)).toContain(notice.copyKey);
  });

  it("is still due when the person moves their words out of an artboard that is too large for one", async () => {
    const limit = (storage: CanvasStorage): CanvasStorage => ({ ...storage, maxValueBytes: 30_000, set: async (key, value, options) => {
      if (value.length > 30_000) throw new Error("value_too_large");
      return storage.set(key, value, options);
    } });
    for (let round = 0; round < 8; round += 1) {
      const cells = new MemoryCells();
      const [one, two, three] = [await openPage(cells, "one", limit), await openPage(cells, "two", limit), await openPage(cells, "three", limit)];
      const src = `data:image/png;base64,${"A".repeat(40_000)}`;
      one.editor.edit([{ op: "insert", parentId: "hero", node: { id: "big", tag: "img", attrs: { src } } }, { op: "update_text", nodeId: "title", text: "Mine" }], "Mine");
      two.editor.edit([{ op: "update_text", nodeId: "title", text: "Theirs" }], "Theirs");
      await finish(two.sync.flush());
      await vi.advanceTimersByTimeAsync(3000);
      one.editor.edit([{ op: "move", nodeId: "title", parentId: "side" }], "Move");
      await finish(one.sync.flush());
      await vi.advanceTimersByTimeAsync(3000);
      // Nobody else can have seen these words, so the window says that they are not saved.
      expect(one.editor.state.status.state).toBe("error");
      three.editor.edit([{ op: "delete", nodeId: "side" }], "Delete");
      await finish(three.sync.flush());
      await vi.advanceTimersByTimeAsync(3000);
      one.editor.edit([{ op: "delete", nodeId: "big" }], "Smaller");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(one.editor.state.status.state).toBe("saved");
      const texts = [(await openPage(cells, "fresh", limit)).editor.state.doc.nodes.title?.text, ...copiesIn(cells).flatMap((key) => stored(cells, key).nodes.map((node: any) => node.text))];
      expect(texts).toContain("Mine");
    }
  });

  it.each([0, 1, 2])("has a layer that the person moved while someone else took its group to a third artboard (after copy %i)", async (after) => {
    const cells = new MemoryCells();
    let copies = 0;
    let move = () => {};
    const mine = await openPage(cells, "mine", (storage) => ({ ...storage, async set(key, value, options) {
      if (key.startsWith("conflict/") && copies++ === after) move();
      return storage.set(key, value, options);
    } }), busyDoc);
    const theirs = await openPage(cells, "theirs", undefined, busyDoc);
    await vi.advanceTimersByTimeAsync(3000);
    let isMoved = false;
    move = () => void (isMoved = Boolean(mine.editor.edit([{ op: "move", nodeId: "b", parentId: "third", index: 0 }], "Move")) && mine.editor.state.doc.nodes.b!.parentId === "third");
    mine.editor.edit([{ op: "insert", parentId: "row", index: 1, node: { id: "new", tag: "p" } }, { op: "delete", nodeId: "card" }, { op: "toggle", nodeId: "side", hidden: false }, { op: "rename", nodeId: "side", name: "Mine" }], "Mine");
    theirs.editor.edit([{ op: "move", nodeId: "row", parentId: "side", index: 2 }], "Theirs");
    await finish(theirs.sync.flush());
    await finish(mine.sync.flush());
    await vi.advanceTimersByTimeAsync(30_000);
    if (!isMoved) move();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mine.editor.state.status.state).toBe("saved");
    const homes = [(await openPage(cells, "fresh")).editor.state.doc.nodes.b?.parentId, ...copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: any) => node.id === "b")?.parentId)];
    expect(homes).toContain("third");
  });

  it("is never deleted only because there are many", async () => {
    const cells = new MemoryCells();
    const [mine, other] = [await openPage(cells, "mine"), await openPage(cells, "other")];
    for (let round = 0; round < 25; round += 1) {
      mine.editor.edit([rename(`Name ${round}`)], "Rename");
      expect(await finish(other.byHand([text(`Text ${round}`)]))).toEqual({ ok: true });
      await finish(mine.sync.flush());
    }
    expect(copiesIn(cells)).toHaveLength(25);
    expect(mine.editor.state.conflicts.map(({ copyKey }) => copyKey).sort()).toEqual(copiesIn(cells).sort());
  });
});
