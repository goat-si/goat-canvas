import { expect, it } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { FRAME_PREFIX, parseFrame, serializeFrame } from "../../src/core/records.ts";
import { COPY_SUFFIX, matchesCopy, restoreConflictCopy } from "../../src/storage/conflicts.ts";
import { memoryStorage } from "../../src/storage/memory.ts";
import { completeRestore } from "../../src/storage/restore.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

const key = "conflict/canvas/frame/hero/1234";
async function recovery() {
  const storage = memoryStorage();
  const { doc, created } = applyLayerPatches(sampleDoc(), [
    { op: "create_component", nodeId: "row" },
    { op: "instantiate_component", nodeId: "row", parentId: "hero" },
    { op: "set_link", nodeId: "a", linkToArtboardId: "hero", transition: "fade" },
    { op: "set_link", nodeId: "b", linkToArtboardId: "side" },
  ]);
  const local = apply(doc, [{ op: "toggle", nodeId: created[0]!, hidden: true }]);
  const payload = serializeFrame(local, "hero")!;
  await storage.set(key, payload);
  const result = await restoreConflictCopy(storage, local, key, { dismiss: false });
  return { storage, result, local, payload };
}

it("keeps the original when persisted metadata alone changed during recovery", async () => {
  const { storage, result, payload } = await recovery();
  const { doc, frameId } = result;
  const master = doc.nodes[frameId]!.children[1]!;
  const button = doc.nodes[master]!.children[0]!;
  const changed = apply(doc, [{ op: "set_link", nodeId: button, linkToArtboardId: frameId, transition: "slide" }]);
  await storage.set(FRAME_PREFIX + frameId, serializeFrame(changed, frameId)!);
  await expect(completeRestore(storage, result, () => doc)).rejects.toThrow(/changed/);
  expect((await storage.getWithRev(key))?.value).toEqual(payload);
});

it("remaps local links and source IDs on side-by-side restore and checks every linked field", async () => {
  const { storage, result, payload } = await recovery();
  const original = parseFrame(payload)!;
  const { doc, frameId } = result;
  const master = doc.nodes[frameId]!.children[1]!;
  const instance = doc.nodes[frameId]!.children[2]!;
  const first = doc.nodes[instance]!.children[0]!;
  const second = doc.nodes[instance]!.children[1]!;
  expect(doc.nodes[instance]).toMatchObject({ instanceOf: master, overrides: ["hidden"] });
  expect(doc.nodes[first]).toMatchObject({ sourceId: doc.nodes[master]!.children[0], linkToArtboardId: frameId, transition: "fade" });
  expect(doc.nodes[second]!.linkToArtboardId).toBe("side");
  expect(matchesCopy(doc, frameId, original, COPY_SUFFIX)).toBe(true);
  for (const [id, change] of [
    [master, { component: undefined }], [instance, { instanceOf: "row" }], [first, { sourceId: "a" }],
    [first, { linkToArtboardId: "hero" }], [instance, { overrides: [] }], [first, { transition: "slide" }],
  ] as const) {
    const changed = { ...doc, nodes: { ...doc.nodes, [id]: { ...doc.nodes[id]!, ...change } } };
    expect(matchesCopy(changed, frameId, original, COPY_SUFFIX)).toBe(false);
  }
  await storage.set(FRAME_PREFIX + frameId, serializeFrame(doc, frameId)!);
  await completeRestore(storage, result, () => doc);
  expect(await storage.getWithRev(key)).toBeNull();
});

it("remaps a colliding master and its descendants on replace without changing the moved original", async () => {
  const { local, storage } = await recovery();
  const moved = apply(local, [{ op: "move", nodeId: "row", parentId: "side" }]);
  const { doc } = await restoreConflictCopy(storage, moved, key, { mode: "replace", dismiss: false });
  const master = doc.nodes.hero!.children[1]!;
  const instance = doc.nodes.hero!.children[2]!;
  expect(master).not.toBe("row");
  expect(doc.nodes[instance]!.instanceOf).toBe(master);
  expect(doc.nodes[doc.nodes[instance]!.children[0]!]!.sourceId).toBe(doc.nodes[master]!.children[0]);
  expect(doc.nodes.row!.parentId).toBe("side");
  expect(treeProblems(doc)).toEqual([]);
});

it("preserves the recovery suffix on a linked frame with an external master through the next edit", async () => {
  const storage = memoryStorage();
  const { doc, created } = applyLayerPatches(sampleDoc(), [
    { op: "create_component", nodeId: "hero" },
    { op: "instantiate_component", nodeId: "hero", parentId: "page-1" },
  ]);
  const id = created[0]!;
  const copyKey = `conflict/canvas/frame/${id}/111`;
  const payload = serializeFrame(doc, id)!;
  await storage.set(copyKey, payload);
  const result = await restoreConflictCopy(storage, doc, copyKey, { dismiss: false });
  const edited = apply(result.doc, [{ op: "rename", nodeId: "side", name: "Other" }]);
  expect(edited.nodes[result.frameId]).toMatchObject({ name: "Hero" + COPY_SUFFIX, instanceOf: "hero" });
  expect(matchesCopy(edited, result.frameId, parseFrame(payload)!, COPY_SUFFIX)).toBe(true);
});
