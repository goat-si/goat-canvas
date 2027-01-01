import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync, type SaveStatus } from "../../src/storage/sync.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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

interface Client {
  doc: CanvasDoc;
  sync: DocSync;
  status: SaveStatus;
}
/** `limit` is the largest value the storage takes, as GOAT has one. Without it everything fits. */
interface Case {
  readonly seed: number;
  readonly limit: number;
}

const SEEDS = Number(process.env.SYNC_SEEDS ?? 40);
const FIRST = Number(process.env.SYNC_FIRST ?? 1);
const CASES: Case[] = Array.from({ length: SEEDS }, (_, i) => FIRST + i).flatMap((seed) => [{ seed, limit: Number.POSITIVE_INFINITY }, { seed, limit: 30_000 }]);
const image = (size: number) => `data:image/png;base64,${"iVBO".repeat(size / 4)}`;

it.each(CASES)("three people and a watcher, late and lost answers (seed $seed, limit $limit)", async ({ seed, limit }) => {
  const random = generator(seed * 7919);
  // IDs and edit marks come from here too, so that a seed always gives the same run.
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  let calm = false;
  let writes = 0;
  const watcherWrites: string[] = [];
  // Old conflict copies are pruned on purpose, so every copy ever written counts here.
  const copies: string[] = [];
  // What another edit came before. One of the two windows is told, so that undo leads back to it.
  const replacedWords: string[] = [];
  cells.listeners.add(({ key, op, source }) => {
    writes += 1;
    if (source === "watcher") watcherWrites.push(key);
    if (op === "set" && key.startsWith("conflict/")) copies.push(cells.cells.get(key)!.value!);
  });
  const limited = (storage: CanvasStorage): CanvasStorage => ({
    ...storage, maxValueBytes: limit,
    set: (key, value, options) => (value.length > limit ? Promise.reject(new Error("value_too_large")) : storage.set(key, value, options)),
  });
  const open = async (name: string): Promise<Client> => {
    const client: Client = { doc: sampleDoc(), sync: null as unknown as DocSync, status: { state: "saved" } };
    client.sync = new DocSync(unreliable(limited(memoryStorage(cells, name)), random, () => calm), {
      getDoc: () => client.doc, onStatus: (status) => void (client.status = status), onConflict: () => {},
      adopt(doc, _changed, replaced) {
        client.doc = doc;
        for (const { theirs, fields } of [...(replaced?.nodes ?? []), ...(replaced?.beaten ?? []).map(({ mine, fields }) => ({ theirs: mine, fields }))]) replacedWords.push(...fields.flatMap((field) => (field === "text" ? [theirs.text ?? ""] : field === "attrs.title" ? [theirs.attrs.title ?? ""] : [])));
      },
    });
    const loading = client.sync.load();
    await vi.advanceTimersByTimeAsync(2000);
    const { doc, empty } = await loading;
    if (!empty) client.doc = doc;
    client.sync.start();
    await vi.advanceTimersByTimeAsync(3000);
    return client;
  };
  const people = [await open("one"), await open("two"), await open("three")];
  const watcher = await open("watcher");
  const inserted = new Set(Object.keys(sampleDoc().nodes));
  const deleted = new Set<string>();
  const pictures = new Set<string>();
  /** Everything that was typed or set and not replaced by someone who saw it. */
  const words = new Map<string, string>();
  let edits = 0;
  writes = 0;
  for (let i = 0; i < 60; i += 1) {
    const client = people[random(3)]!;
    const ids = Object.keys(client.doc.nodes);
    const pick = () => ids[random(ids.length)]!;
    const id = `n${seed}-${i}`;
    const src = image((random(3) + 1) * 8000);
    const ops: LayerPatchOp[] = [
      { op: "insert", parentId: pick(), node: { id, tag: "div", name: id } }, { op: "move", nodeId: pick(), parentId: pick(), index: random(3) }, { op: "move", nodeId: pick(), parentId: pick() },
      { op: "rename", nodeId: pick(), name: `Name ${i}` }, { op: "insert", parentId: "page-1", node: { id, tag: "div", name: id } }, { op: "delete", nodeId: pick() },
      { op: "insert", parentId: pick(), node: { id, tag: "img", name: id, attrs: { src } } },
    ];
    const target = pick();
    const typed: LayerPatchOp = random(2) === 0 ? { op: "update_text", nodeId: target, text: `typed-${i}.` } : { op: "update_attrs", nodeId: target, attrs: { title: `typed-${i}.` } };
    const op = random(3) === 0 ? typed : ops[random(5) === 0 ? 6 : random(random(4) === 0 ? 6 : 4)]!;
    try {
      const { doc } = applyLayerPatches(client.doc, [op]);
      if (op.op === "insert") inserted.add(id);
      if (doc.nodes[id]?.tag === "img") pictures.add(src);
      const wordsIn = ({ nodes }: CanvasDoc) => new Set(Object.values(nodes).flatMap(({ text = "", attrs }) => [text, attrs.title ?? ""]));
      const now = wordsIn(doc);
      // Seen by this person and gone after the edit: replaced or deleted on purpose.
      for (const word of wordsIn(client.doc)) if (!now.has(word)) words.delete(word);
      if (op === typed) words.set(`typed-${i}.`, target);
      for (const old in client.doc.nodes) if (!doc.nodes[old]) deleted.add(old);
      client.doc = doc;
      client.sync.noteChange();
      edits += 1;
    } catch {
      continue;
    }
    await vi.advanceTimersByTimeAsync(random(400));
  }
  calm = true;
  await vi.advanceTimersByTimeAsync(120_000);
  const settled = writes;
  await vi.advanceTimersByTimeAsync(180_000);
  expect(writes - settled, "writes although nobody edits").toBe(0);
  expect(watcherWrites, "writes by the client that only watches").toEqual([]);
  expect(settled, `writes for ${edits} edits`).toBeLessThan(edits * 6);

  const fresh = await open("fresh");
  const everyone = [...people, watcher, fresh];
  // What does not fit into the storage must at least still be on the screen of the person who made it.
  const kept = [...copies, ...[...cells.cells.values()].map((cell) => cell.value ?? ""), ...people.map(({ doc }) => JSON.stringify(Object.values(doc.nodes)))].join("\n");
  expect([...inserted].filter((id) => !deleted.has(id) && !kept.includes(`"id":"${id}"`)), "lost layers").toEqual([]);
  for (const { status } of everyone) expect(["saved", "error"], "nobody is left waiting").toContain(status.state);
  // A stale stored copy does not count: what a fresh client shows, a conflict copy, or the screen of its author if it is refused.
  const visible = [...copies, ...replacedWords, JSON.stringify(Object.values(fresh.doc.nodes)), ...people.filter(({ status }) => status.state === "error").map(({ doc }) => JSON.stringify(Object.values(doc.nodes)))].join("\n");
  expect([...words].filter(([word]) => !visible.includes(word)), "lost words").toEqual([]);
  for (const { doc } of everyone) {
    expect(treeProblems(doc)).toEqual([]);
    for (const node of Object.values(doc.nodes)) if (node.attrs.src) expect(pictures.has(node.attrs.src), "a picture is whole").toBe(true);
  }
  const refusedBy = people.filter(({ status }) => status.state === "error");
  if (limit === Number.POSITIVE_INFINITY) expect(refusedBy).toEqual([]);
  for (const client of everyone) {
    if (!refusedBy.includes(client)) expect(client.status).toEqual({ state: "saved" });
    if (refusedBy.length === 0) expect(content(client.doc)).toEqual(content(fresh.doc));
  }
});
