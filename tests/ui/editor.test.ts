import { afterEach, describe, expect, it, vi } from "vitest";
import { saveStatusOf, Editor } from "../../src/state/editor.ts";
import { DocSync } from "../../src/storage/sync.ts";
import { memoryStorage } from "../../src/storage/memory.ts";
import { serializeFrame } from "../../src/core/records.ts";
import { innermost } from "../../src/panels/changedLayers.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

const at = (width: number) => vi.stubGlobal("innerWidth", width);
afterEach(() => vi.unstubAllGlobals());

describe("pages", () => {
  it("duplicates a page right after the original, with the same names, as one undo step", () => {
    const editor = new Editor(sampleDoc());
    editor.addPage();
    const steps = editor.state.history.past.length;
    editor.duplicatePage("page-1");
    const { doc, pageId } = editor.state;
    expect(doc.pages.map((page) => page.name)).toEqual(["Page 1", "Page 1 copy", "Page 2"]);
    const copy = doc.pages[1]!;
    expect(pageId).toBe(copy.id);
    expect(copy.frameIds.map((id) => doc.nodes[id]!.name)).toEqual(["Hero", "Side"]);
    expect(copy.frameIds).not.toContain("hero");
    expect(copy.frameIds.map((id) => [doc.frames[id]!.x, doc.frames[id]!.width])).toEqual(["hero", "side"].map((id) => [doc.frames[id]!.x, doc.frames[id]!.width]));
    expect(treeProblems(doc)).toEqual([]);
    expect(editor.state.history.past.length).toBe(steps + 1);
    editor.undo();
    expect(editor.state.doc.pages.map((page) => page.name)).toEqual(["Page 1", "Page 2"]);
    expect(Object.keys(editor.state.doc.frames).sort()).toEqual(["hero", "side"]);
  });
});

describe("panels", () => {
  const open = (editor: Editor) => [editor.state.leftOpen, editor.state.rightOpen];

  it("clears both and brings the same ones back", () => {
    at(1440);
    const editor = new Editor(sampleDoc());
    editor.togglePanel("left");
    editor.togglePanels();
    expect(open(editor)).toEqual([false, false]);
    editor.togglePanels();
    expect(open(editor)).toEqual([false, true]);
  });
  it("opens one at a time in a narrow window", () => {
    at(440);
    const editor = new Editor(sampleDoc());
    expect(open(editor)).toEqual([false, false]);
    editor.togglePanel("left");
    editor.togglePanel("right");
    expect(open(editor)).toEqual([false, true]);
    editor.togglePanels();
    editor.togglePanels();
    expect(open(editor).filter(Boolean)).toHaveLength(1);
  });
  it("shows the canvas when the dock gets narrow, and restores the panels when it is wide again", () => {
    at(1440);
    const editor = new Editor(sampleDoc());
    at(440);
    editor.fitPanels(true);
    expect(open(editor)).toEqual([false, false]);
    at(1440);
    editor.fitPanels(false);
    expect(open(editor)).toEqual([true, true]);
  });
  it("never gets stuck without panels, whatever hid them", () => {
    at(1440);
    const editor = new Editor(sampleDoc());
    const resize = (width: number) => {
      at(width);
      editor.fitPanels(width < 860);
    };
    editor.togglePanels();
    resize(440);
    resize(1440);
    expect(open(editor)).toEqual([true, true]);
    editor.togglePanels();
    editor.togglePanels();
    expect(open(editor)).toEqual([true, true]);
    resize(440);
    editor.togglePanel("left");
    editor.togglePanels();
    editor.togglePanels();
    expect(open(editor)).toEqual([true, false]);
    editor.togglePanels();
    resize(900);
    expect(open(editor)).toEqual([true, true]);
  });
  it("keeps every copy of an artboard that was changed twice elsewhere", () => {
    const editor = new Editor(sampleDoc());
    for (const copyKey of ["one", "two", "two"]) editor.addConflict({ frameId: "hero", name: "Hero", copyKey });
    expect(editor.state.conflicts.map((notice) => notice.copyKey)).toEqual(["one", "two"]);
  });
  it("puts restored copies below each other", async () => {
    const editor = new Editor(sampleDoc());
    const storage = memoryStorage();
    for (const stamp of [1, 2]) await storage.set("conflict/canvas/frame/hero/" + stamp, serializeFrame(sampleDoc(), "hero")!);
    editor.sync = new DocSync(storage, {
      getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
    });
    await editor.sync.load();
    editor.sync.start();
    await editor.discoverConflicts();
    expect(editor.state.conflicts).toHaveLength(2);
    const first = editor.state.conflicts[0]!;
    const write = storage.set;
    storage.set = async (key, value, options) => {
      if (key.startsWith("canvas/frame/f")) throw new Error("quota_exceeded");
      return write(key, value, options);
    };
    await editor.resolveConflict(first, "restore");
    expect(editor.state.conflicts).toHaveLength(2);
    expect(await storage.keys("conflict/")).toHaveLength(2);
    expect(editor.state.status.state).toBe("error");
    editor.undo();
    expect(Object.keys(editor.state.doc.frames)).toHaveLength(2);
    storage.set = write;
    for (const notice of editor.state.conflicts) await Promise.all([editor.resolveConflict(notice, "restore"), editor.resolveConflict(notice, "restore")]);
    expect(await storage.keys("conflict/")).toEqual([]);
    editor.sync.stop();
    const { doc } = editor.state;
    expect(doc.pages[0]!.frameIds.map((id) => doc.frames[id]!.y)).toEqual([0, 0, 680, 1360]);
  });
  it("keeps trying to save finished words that the storage has refused", async () => {
    vi.useFakeTimers();
    try {
      const editor = new Editor(sampleDoc());
      const storage = memoryStorage();
      editor.sync = new DocSync(storage, {
        getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed),
        onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
      });
      await editor.sync.load();
      editor.sync.start();
      const start = editor.state.doc;
      editor.patch([{ op: "delete", nodeId: "title" }], "Delete", "agent");
      await editor.sync.flush();
      const refusal = vi.spyOn(storage, "set").mockRejectedValue(new Error("quota_exceeded"));
      editor.commitText(start, "title", "Unpublished draft");
      await vi.advanceTimersByTimeAsync(12_000);
      expect(refusal.mock.calls.length).toBeGreaterThan(1);
      expect(saveStatusOf(editor.state).state).toBe("error");
      refusal.mockRestore();
      await vi.advanceTimersByTimeAsync(6000);
      expect(editor.state.drafts).toEqual([]);
      expect(saveStatusOf(editor.state)).toEqual({ state: "saved" });
      const copies = await storage.keys("conflict/");
      expect(copies).toHaveLength(1);
      expect((await storage.getWithRev(copies[0]!))?.value).toContain("Unpublished draft");
      editor.sync.stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it("retains a deleted layer's draft on write failure, then saves it without overwriting the document", async () => {
    const editor = new Editor(sampleDoc());
    const storage = memoryStorage();
    editor.sync = new DocSync(storage, {
      getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
    });
    await editor.sync.load();
    editor.sync.start();
    const start = editor.state.doc;
    editor.patch([{ op: "delete", nodeId: "title" }], "Delete", "agent");
    const write = storage.set;
    vi.spyOn(storage, "set").mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error("storage_timeout");
    });
    editor.commitText(start, "title", "Unpublished draft");
    await editor.sync.flush();
    expect(editor.state.drafts[0]).toMatchObject({ error: "storage_timeout", text: "Unpublished draft" });
    expect(editor.state.status.state).toBe("saved");
    expect(saveStatusOf(editor.state), "the document is saved, but these words are not").toEqual({ state: "error", detail: "Text not saved." });
    await editor.saveDraft(editor.state.drafts[0]!);
    expect(editor.state.drafts).toHaveLength(0);
    expect(await storage.keys("conflict/")).toHaveLength(1);
    expect(editor.state.doc.nodes.title).toBeUndefined();
    const notice = editor.state.conflicts[0]!;
    expect((await storage.getWithRev(notice.copyKey))?.value).toContain("Unpublished draft");
    await editor.resolveConflict(notice, "discard");
    expect(await storage.keys("conflict/")).toEqual([]);
    editor.sync.stop();
  });
  it("reuses the exact saved restore after reload and keeps the draft across an undo racing cleanup", async () => {
    const storage = memoryStorage();
    const key = "conflict/canvas/frame/hero/42";
    const value = serializeFrame(sampleDoc(), "hero")!;
    await storage.set(key, value);
    const load = async () => {
      const editor = new Editor(sampleDoc());
      editor.sync = new DocSync(storage, {
        getDoc: () => editor.state.doc, adopt: (doc, ids) => editor.adopt(doc, ids),
        onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
      });
      const result = await editor.sync.load();
      if (!result.empty) editor.load(result.doc);
      editor.sync.start();
      await editor.discoverConflicts();
      return editor;
    };
    const first = await load();
    vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("storage_timeout"));
    await first.resolveConflict(first.state.conflicts[0]!, "restore");
    first.sync!.stop();
    const next = await load();
    const remove = storage.delete;
    await next.resolveConflict(next.state.conflicts[0]!, "restore");
    expect(Object.keys(next.state.doc.frames)).toHaveLength(3);
    expect(await storage.getWithRev(key)).toBeNull();
    const second = "conflict/canvas/frame/hero/43";
    await storage.set(second, value);
    await next.discoverConflicts();
    storage.delete = async (key, options) => {
      if (key === second) {
        next.undo();
      }
      return remove(key, options);
    };
    await next.resolveConflict(next.state.conflicts[0]!, "restore");
    expect(await storage.getWithRev(second)).toBeNull();
    await next.sync!.flush();
    const afterUndo = await load();
    expect(afterUndo.state.conflicts.map((copy) => copy.copyKey)).toEqual([second]);
    await afterUndo.resolveConflict(afterUndo.state.conflicts[0]!, "restore");
    expect(afterUndo.state.conflicts).toHaveLength(0);
    expect(await storage.keys("conflict-restore/")).toEqual([
      "conflict-restore/canvas/frame/hero/42",
      "conflict-restore/canvas/frame/hero/43",
    ]);
    const last = "conflict/canvas/frame/hero/44";
    const original = value.replace("Hello", "Only draft");
    await storage.set(last, original);
    await afterUndo.discoverConflicts();
    const write = storage.set;
    let interrupted = false;
    storage.delete = async (key, options) => {
      if (key === last) {
        interrupted = true;
        afterUndo.undo();
        storage.set = async () => { throw new Error("rate_limited"); };
      }
      return remove(key, options);
    };
    await afterUndo.resolveConflict(afterUndo.state.conflicts[0]!, "restore");
    expect(interrupted).toBe(true);
    expect(afterUndo.state.status.state).toBe("error");
    // A second client opens before any compensating write or retry can succeed.
    const immediate = await load();
    expect(immediate.state.conflicts.map((copy) => copy.copyKey)).toEqual([last]);
    immediate.sync!.stop();
    const preserved = await storage.getWithRev("conflict-restore/canvas/frame/hero/44");
    expect(preserved?.value).toBe(original);
    await afterUndo.sync!.flush();
    expect(afterUndo.state.status).toMatchObject({ state: "error", detail: "Saving again in a moment" });
    storage.set = write;
    storage.delete = remove;
    await afterUndo.sync!.flush();
    afterUndo.sync!.stop();
    const reopened = await load();
    expect(reopened.state.conflicts.map((copy) => copy.copyKey)).toEqual([last]);
    await reopened.resolveConflict(reopened.state.conflicts[0]!, "restore");
    expect(Object.values(reopened.state.doc.nodes).filter((node) => node.text === "Only draft")).toHaveLength(1);
    expect(reopened.state.conflicts).toHaveLength(0);
    reopened.sync!.stop();
    const verified = await load();
    expect(verified.state.conflicts).toHaveLength(0);
    expect(Object.values(verified.state.doc.nodes).filter((node) => node.text === "Only draft")).toHaveLength(1);
    verified.sync!.stop();
    expect(next.state.conflicts).toHaveLength(1);
    next.sync!.stop();
  });
  it("forgets the cleared panels once another one is opened", () => {
    at(1440);
    const editor = new Editor(sampleDoc());
    editor.togglePanels();
    editor.openRight("code");
    at(440);
    editor.fitPanels(true);
    at(1440);
    editor.fitPanels(false);
    expect(open(editor)).toEqual([false, true]);
  });
  it("leaves panels closed that a person closed one by one", () => {
    at(1440);
    const editor = new Editor(sampleDoc());
    editor.togglePanel("left");
    editor.togglePanel("right");
    at(440);
    editor.fitPanels(true);
    at(1440);
    editor.fitPanels(false);
    expect(open(editor)).toEqual([false, false]);
    editor.togglePanels();
    expect(open(editor)).toEqual([true, true]);
  });
});

describe("changes from outside", () => {
  it("remembers what an agent changed, and nothing for a person", () => {
    const editor = new Editor(sampleDoc());
    editor.edit([{ op: "rename", nodeId: "a", name: "Mine" }], "Rename");
    expect(editor.state.outside).toBeNull();
    editor.patch([{ op: "update_text", nodeId: "title", text: "Hi" }], "Agent", "agent");
    expect(editor.state.outside).toEqual({ source: "agent", ids: ["title"] });
  });
  it("points at the new layer and not at the box around it", () => {
    const editor = new Editor(sampleDoc());
    const { created } = editor.patch([{ op: "insert", parentId: "row", node: { tag: "div", name: "New" } }], "Agent", "agent");
    expect(editor.state.outside!.ids).toContain("row");
    expect(innermost(editor.state.doc, editor.state.outside!.ids)).toEqual(created);
    expect(innermost(editor.state.doc, ["gone", "hero"])).toEqual(["hero"]);
  });
});
