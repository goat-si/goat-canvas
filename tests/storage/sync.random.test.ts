import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function generator(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

/** Answers late, and now and then loses the answer of a write that did land. */
function unreliable(storage: CanvasStorage, random: (limit: number) => number, calm: () => boolean): CanvasStorage {
  const late = async <T>(work: () => Promise<T>, write: boolean): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, random(60)));
    const result = await work();
    await new Promise((resolve) => setTimeout(resolve, random(60)));
    if (write && !calm() && random(12) === 0) throw new Error("storage_timeout");
    return result;
  };
  return {
    ...storage,
    getWithRev: (key) => late(() => storage.getWithRev(key), false),
    set: (key, value, options) => late(() => storage.set(key, value, options), true),
    delete: (key, options) => late(() => storage.delete(key, options), true),
    onChange: (callback) => storage.onChange((event) => setTimeout(callback, random(80), event)),
  };
}

const content = (doc: CanvasDoc) => ({
  frames: Object.fromEntries(Object.values(doc.frames).map((frame) => [frame.id, { ...frame, rev: 0 }])),
  nodes: Object.fromEntries(Object.entries(doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1))),
});

it.each(Array.from({ length: 40 }, (_, i) => i + 1))("three people, late and lost answers, no layer lost (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const cells = new MemoryCells();
  let calm = false;
  // Old conflict copies are pruned on purpose, so every copy ever written counts here.
  const copies: string[] = [];
  cells.listeners.add(({ key, op }) => op === "set" && key.startsWith("conflict/") && copies.push(cells.cells.get(key)!.value!));
  const open = async (name: string) => {
    const client = { doc: sampleDoc(), sync: null as unknown as DocSync };
    client.sync = new DocSync(unreliable(memoryStorage(cells, name), random, () => calm), {
      getDoc: () => client.doc, adopt: (doc) => void (client.doc = doc), onStatus: () => {}, onConflict: () => {},
    });
    const loading = client.sync.load();
    await vi.advanceTimersByTimeAsync(2000);
    const { doc, empty } = await loading;
    if (!empty) client.doc = doc;
    client.sync.start();
    await vi.advanceTimersByTimeAsync(3000);
    return client;
  };
  const clients = [await open("one"), await open("two"), await open("three")];
  const inserted = new Set(Object.keys(sampleDoc().nodes));
  const deleted = new Set<string>();
  for (let i = 0; i < 60; i += 1) {
    const client = clients[random(3)]!;
    const ids = Object.keys(client.doc.nodes);
    const pick = () => ids[random(ids.length)]!;
    const id = `n${seed}-${i}`;
    const ops: LayerPatchOp[] = [
      { op: "insert", parentId: pick(), node: { id, tag: "div" } }, { op: "move", nodeId: pick(), parentId: pick(), index: random(3) }, { op: "move", nodeId: pick(), parentId: pick() },
      { op: "rename", nodeId: pick(), name: `Name ${i}` }, { op: "insert", parentId: "page-1", node: { id, tag: "div" } }, { op: "delete", nodeId: pick() },
    ];
    const op = ops[random(random(4) === 0 ? 6 : 4)]!;
    try {
      const { doc } = applyLayerPatches(client.doc, [op]);
      if (op.op === "insert") inserted.add(id);
      for (const old in client.doc.nodes) if (!doc.nodes[old]) deleted.add(old);
      client.doc = doc;
      client.sync.noteChange();
    } catch {
      continue;
    }
    await vi.advanceTimersByTimeAsync(random(400));
  }
  calm = true;
  await vi.advanceTimersByTimeAsync(120_000);
  const fresh = await open("fresh");
  await vi.advanceTimersByTimeAsync(30_000);
  const stored = [...copies, ...[...cells.cells.values()].map((cell) => cell.value ?? "")].join("\n");
  const missing = [...inserted].filter((id) => !deleted.has(id) && !stored.includes(`"id":"${id}"`));
  expect(missing, "layers in neither an artboard nor a conflict copy").toEqual([]);
  for (const { doc } of [...clients, fresh]) {
    expect(treeProblems(doc)).toEqual([]);
    expect(content(doc)).toEqual(content(fresh.doc));
  }
});
