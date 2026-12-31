import { describe, expect, it, vi } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { FRAME_PREFIX, serializeFrame } from "../../src/core/records.ts";
import { createEngine } from "../../src/mcp/engine.ts";
import { Editor } from "../../src/state/editor.ts";
import { listConflictCopies, restoreConflictCopy } from "../../src/storage/conflicts.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import type { CanvasDoc } from "../../src/core/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";
import { openFileHost } from "../../mcp-server/fileHost.ts";

function linked() {
  const { doc, created } = applyLayerPatches(sampleDoc(), [
    { op: "create_component", nodeId: "row" },
    { op: "instantiate_component", nodeId: "row", parentId: "side" },
  ]);
  const id = created[0]!;
  return { doc, id, child: doc.nodes[id]!.children[0]! };
}

async function storePair(master: CanvasDoc, instance: CanvasDoc) {
  const cells = new MemoryCells();
  const store = memoryStorage(cells, "writer");
  await store.set(FRAME_PREFIX + "hero", serializeFrame(master, "hero")!);
  await store.set(FRAME_PREFIX + "side", serializeFrame(instance, "side")!);
  const open = async () => {
    const storage = memoryStorage(cells, "watcher");
    const writes = vi.spyOn(storage, "set");
    const editor = new Editor();
    const sync = new DocSync(storage, {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.set({ conflicts: [notice] }),
    });
    editor.load((await sync.load()).doc);
    sync.start();
    await sync.flush();
    return { editor, sync, writes, storage };
  };
  return { open, store };
}

describe("linked artboards saved independently", () => {
  it("keeps a newer instance intact and never writes from a watcher while its master catches up", async () => {
    const { doc, id } = linked();
    const added = apply(doc, [{ op: "insert", parentId: "row", node: { id: "extra", tag: "span", text: "Default" } }]);
    const extra = added.nodes[id]!.children[2]!;
    const local = apply(added, [{ op: "update_text", nodeId: extra, text: "My edit" }]);
    const { open, store } = await storePair(doc, local);
    const { editor, sync, writes } = await open();
    expect(writes).not.toHaveBeenCalled();
    expect(editor.state.doc.nodes[extra]?.text).toBe("My edit");
    expect(apply(editor.state.doc, [{ op: "rename", nodeId: "title", name: "Title two" }]).nodes[extra]?.text).toBe("My edit");
    await store.set(FRAME_PREFIX + "hero", serializeFrame(added, "hero")!, { expectedRev: 1 });
    await sync.flush();
    expect(editor.state.doc.nodes[extra]?.text).toBe("My edit");
    expect(writes).not.toHaveBeenCalled();
    expect(editor.state.conflicts).toEqual([]);
    expect(treeProblems(editor.state.doc)).toEqual([]);
    sync.stop();
  });

  it("rejects stale revisions for new master values projected on an older stored instance", async () => {
    const { doc, child } = linked();
    const { open, store } = await storePair(doc, doc);
    let prior = doc.frames.side!.rev;
    let master = doc;
    for (const text of ["Second version", "Third version"]) {
      master = apply(master, [{ op: "update_text", nodeId: "a", text }]);
      await store.set(FRAME_PREFIX + "hero", serializeFrame(master, "hero")!);
      const { editor, sync, writes } = await open();
      const engine = createEngine({ ...await openFileHost(null, false), getDoc: () => editor.state.doc,
        commit: (result, label) => editor.commitPatch(result, label, "agent") });
      const before = editor.state.doc;
      expect(before.nodes[child]!.text).toBe(text);
      await expect(engine.call("patch_layers", { expectedRev: prior, ops: [{ op: "update_text", nodeId: child, text: "Stale" }] })).rejects.toMatchObject({ code: "conflict" });
      expect(editor.state.doc).toBe(before);
      expect(before.frames.side!.rev).toBeGreaterThan(prior);
      prior = before.frames.side!.rev;
      expect(writes).not.toHaveBeenCalled();
      sync.stop();
    }
  });

  it("retains a recovered override even when its source was removed from the external master", async () => {
    const { doc, child } = linked();
    const local = apply(doc, [{ op: "update_text", nodeId: child, text: "Recovered" }]);
    const newer = apply(doc, [{ op: "delete", nodeId: "a" }]);
    const { open, store } = await storePair(newer, newer);
    const key = "conflict/canvas/frame/side/1000";
    await store.set(key, serializeFrame(local, "side")!);
    const { sync, editor } = await open();
    const result = await restoreConflictCopy(store, editor.state.doc, key, { dismiss: false });
    editor.load(result.doc);
    sync.noteChange();
    await sync.finishRestore(result);
    sync.stop();
    const again = await open();
    const snapshot = again.editor.state.doc;
    const instance = snapshot.nodes[result.frameId]!.children[0]!;
    expect(snapshot.nodes[instance]!.children.map((id) => snapshot.nodes[id]!.text)).toEqual(["Recovered", "Second"]);
    expect(await listConflictCopies(store, undefined, snapshot)).toEqual([]);
    expect(again.writes).not.toHaveBeenCalled();
    again.sync.stop();
  });

  it("isolates a pre-existing text versus children conflict from unrelated edits", async () => {
    const { doc, id, child } = linked();
    const master = apply(doc, [{ op: "update_text", nodeId: "a", text: "" }, { op: "insert", parentId: "a", node: { tag: "span", text: "New child" } }]);
    const local = apply(doc, [{ op: "update_text", nodeId: child, text: "Local" }]);
    const { open } = await storePair(master, local);
    const { editor, sync } = await open();
    const edited = apply(editor.state.doc, [
      { op: "rename", nodeId: "title", name: "Unrelated" },
      { op: "insert", parentId: "page-1", node: { tag: "div", id: "new-frame" } },
    ]);
    expect(edited.nodes[child]!.text).toBe("Local");
    expect(edited.nodes.title!.name).toBe("Unrelated");
    expect(edited.frames["new-frame"]).toBeDefined();
    expect(apply(edited, [{ op: "detach_instance", nodeId: id }]).nodes[child]!.text).toBe("Local");
    sync.stop();
  });

  for (const change of ["detach", "delete"] as const) {
    it(`retains edits by a second writer through undo and redo of ${change}`, () => {
      const { doc, id, child } = linked();
      const editor = new Editor(doc);
      editor.edit([change === "detach" ? { op: "detach_instance", nodeId: id } : { op: "delete", nodeId: "row" }], change);
      editor.adopt(apply({ ...editor.state.doc, author: "other" }, [
        { op: "update_text", nodeId: child, text: "Other author" },
        { op: "update_style", nodeId: child, styles: { background: "green" } },
        { op: "toggle", nodeId: child, hidden: true },
      ]), [child]);
      const expected = { text: "Other author", hidden: true, styles: { "background-color": "green" } };
      editor.undo();
      expect(editor.state.doc.nodes[id]!.instanceOf).toBe("row");
      expect(editor.state.doc.nodes[child]).toMatchObject({ ...expected, overrides: ["hidden", "styles.background-color", "text"] });
      editor.redo();
      expect(editor.state.doc.nodes[id]!.instanceOf).toBeUndefined();
      expect(editor.state.doc.nodes[child]).toMatchObject(expected);
    });
  }
});

it("does not recreate layers removed by another writer while an instance was detached", () => {
  const { doc, id, child } = linked();
  const editor = new Editor(doc);
  editor.edit([{ op: "detach_instance", nodeId: id }], "Detach");
  editor.adopt(apply(editor.state.doc, [{ op: "delete", nodeId: child }]), [id]);
  editor.undo();
  expect(editor.state.doc.nodes[child]).toBeUndefined();
  expect(editor.state.doc.nodes[id]!.instanceOf).toBeUndefined();
  expect(editor.state.toasts.at(-1)?.text).toContain("skipped");
});

it("does not discard a local override when a pending replacement reuses a source ID with a different tag", async () => {
  const { doc, id } = linked();
  const replacement = apply(doc, [
    { op: "delete", nodeId: "a" },
    { op: "insert", parentId: "row", index: 0, node: { id: "a", tag: "span", name: "Caption", text: "Default" } },
  ]);
  const child = replacement.nodes[id]!.children[0]!;
  const newer = apply(replacement, [{ op: "update_text", nodeId: child, text: "Overridden span" }]);
  const { open, store } = await storePair(doc, newer);
  const { editor, sync } = await open();
  expect(editor.state.doc.nodes[child]).toMatchObject({ tag: "span", text: "Overridden span" });
  editor.edit([{ op: "rename", nodeId: "side", name: "New title" }], "Rename");
  sync.noteChange();
  await sync.flush();
  await store.set(FRAME_PREFIX + "hero", serializeFrame(replacement, "hero")!);
  await sync.flush();
  const fresh = await open();
  for (const client of [editor, fresh.editor]) {
    expect(client.state.doc.nodes[child]).toMatchObject({ tag: "span", text: "Overridden span", overrides: ["text"] });
  }
  sync.stop();
  fresh.sync.stop();
});

it("does not let a later stored revision reuse a stale projected revision", async () => {
  const { doc, child } = linked();
  const changed = apply(doc, [{ op: "update_text", nodeId: "a", text: "B" }]);
  const { open, store } = await storePair(changed, doc);
  const old = await open();
  const expectedRev = old.editor.state.doc.frames.side!.rev;
  expect(old.editor.state.doc.nodes[child]!.text).toBe("B");
  old.sync.stop();
  let next = changed;
  for (const text of ["C", "D", "E"]) {
    next = apply(next, [{ op: "update_text", nodeId: "a", text }]);
    for (const id of ["hero", "side"]) await store.set(FRAME_PREFIX + id, serializeFrame(next, id)!);
    const { editor, sync } = await open();
    const api = createEngine({ ...await openFileHost(null, false), getDoc: () => editor.state.doc,
      commit: (result, label) => editor.commitPatch(result, label, "agent") });
    expect(editor.state.doc.nodes[child]!.text).toBe(text);
    await expect(api.call("patch_layers", { expectedRev, ops: [{ op: "rename", nodeId: "side", name: "Stale" }] })).rejects.toMatchObject({ code: "conflict" });
    sync.stop();
  }
});

it("does not freeze an instance when a master child is added and removed in the same batch", () => {
  const { doc, id, child } = linked();
  const next = apply(doc, [
    { op: "insert", parentId: "row", node: { id: "tmp", tag: "span", text: "Temp" } },
    { op: "delete", nodeId: "tmp" },
  ]);
  expect(next.nodes[id]!.children).toEqual(doc.nodes[id]!.children);
  expect(apply(next, [{ op: "update_text", nodeId: "a", text: "Later" }]).nodes[child]!.text).toBe("Later");
});

it("keeps both dimensions when relinking a frame resized while detached", () => {
  const { doc, created } = applyLayerPatches(sampleDoc(), [
    { op: "create_component", nodeId: "hero" },
    { op: "instantiate_component", nodeId: "hero", parentId: "page-1" },
  ]);
  const nodeId = created[0]!;
  const editor = new Editor(doc);
  editor.edit([{ op: "detach_instance", nodeId }], "Detach");
  editor.adopt(apply(editor.state.doc, [{ op: "update_style", nodeId, styles: { width: 400, height: 300 } }]), [nodeId]);
  editor.undo();
  expect(editor.state.doc.frames[nodeId]).toMatchObject({ width: 400, height: 300 });
  expect(editor.state.doc.nodes[nodeId]!.overrides).toEqual(["styles.height", "styles.width"]);
  editor.redo();
  expect(editor.state.doc.frames[nodeId]).toMatchObject({ width: 400, height: 300 });
});

it("skips relinking when another writer promotes the detached copy or moves it inside a master", () => {
  const { doc, id } = linked();
  for (const op of [{ op: "create_component", nodeId: id }, { op: "move", nodeId: id, parentId: "row" }] as const) {
    const editor = new Editor(doc);
    editor.edit([{ op: "detach_instance", nodeId: id }], "Detach");
    const remote = apply(editor.state.doc, [op]);
    editor.adopt(remote, [id]);
    editor.undo();
    expect(editor.state.doc).toBe(remote);
    expect(editor.state.doc.nodes[id]!.instanceOf).toBeUndefined();
    expect(editor.state.toasts.at(-1)?.text).toContain("skipped");
  }
});

it("does not undo instance creation over an override from another writer", () => {
  const editor = new Editor(apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }]));
  const result = editor.edit([{ op: "instantiate_component", nodeId: "row", parentId: "side" }], "Place")!;
  const child = result.doc.nodes[result.created[0]!]!.children[0]!;
  const remote = apply(result.doc, [{ op: "update_text", nodeId: child, text: "Another writer" }]);
  editor.adopt(remote, [child]);
  editor.undo();
  expect(editor.state.doc.nodes[child]?.text).toBe("Another writer");
  expect(editor.state.toasts.at(-1)?.text).toContain("skipped");
});

it("does not alias a live projected revision with the next edit made from a fresh projection", async () => {
  const { doc, child } = linked();
  const { open, store } = await storePair(doc, doc);
  const live = await open();
  const edited = apply(doc, [{ op: "update_text", nodeId: "a", text: "Changed" }]);
  await store.set(FRAME_PREFIX + "hero", serializeFrame(edited, "hero")!);
  await live.sync.flush();
  expect(live.editor.state.doc.nodes[child]!.text).toBe("Changed");
  const projectedRev = live.editor.state.doc.frames.side!.rev;
  const fresh = await open();
  const changed = apply(fresh.editor.state.doc, [{ op: "update_text", nodeId: child, text: "Override" }]);
  expect(changed.frames.side!.rev).not.toBe(projectedRev);
  expect(Number.isSafeInteger(changed.frames.side!.rev)).toBe(true);
  fresh.sync.stop();
  live.sync.stop();
});
