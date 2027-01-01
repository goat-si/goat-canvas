import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { subtreeIds } from "../../src/core/tree.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { busyDoc } from "../facts.ts";
import { treeProblems } from "../helpers.ts";
import { type Answer, finish, openPage, type Page, slow } from "../page.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SEEDS = Number(process.env.ORDER_SEEDS ?? 40);
const FIRST = Number(process.env.ORDER_FIRST ?? 1);
const ROUNDS = 10;

interface Call {
  readonly who: string;
  readonly ops: readonly LayerPatchOp[];
  /** What the artboards showed whose revision the caller has named. */
  readonly named: ReadonlyMap<string, string>;
  readonly answer: Answer;
}

/** What people see of a document. Revisions, counts of moves and notes of edits are not part of it. */
const lookOfLayer = ({ id, tag, name, parentId, children, text, styles, attrs, hidden, linkToArtboardId, component, instanceOf, sourceId, overrides }: LayerNode) =>
  [id, tag, name, parentId, children, text, Object.entries(styles).sort(), Object.entries(attrs).sort(), hidden, linkToArtboardId, component, instanceOf, sourceId, overrides];
const byId = <T extends { readonly id: string }>(items: readonly T[]) => [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
/** New layers of one round that stand side by side were put at the end by several agents. Which comes first does not matter. */
const inAnyOrder = (children: readonly string[], round: number): string[] => {
  const isNew = (id: string | undefined) => id?.startsWith(`n${round}`) ?? false;
  const list = [...children];
  for (let i = 0; i < list.length; i += 1) {
    if (!isNew(list[i])) continue;
    let end = i;
    while (isNew(list[end])) end += 1;
    list.splice(i, end - i, ...list.slice(i, end).sort());
    i = end;
  }
  return list;
};
const look = (doc: CanvasDoc, round = -1) => JSON.stringify({
  pages: doc.pages.map(({ id, frameIds }) => [id, frameIds]),
  // A new artboard goes beside the others, also beside one that is taken back a moment later. So its place can differ.
  frames: byId(Object.values(doc.frames)).map(({ id, pageId, width, height }) => [id, pageId, width, height]),
  nodes: byId(Object.values(doc.nodes)).map((node) => lookOfLayer({ ...node, children: inAnyOrder(node.children, round) })),
});
const lookOfFrame = (doc: CanvasDoc, id: string) => JSON.stringify(doc.frames[id] ? byId(subtreeIds(doc.nodes, id).map((layer) => doc.nodes[layer]!)).map(lookOfLayer) : null);

type Look = Readonly<Record<string, readonly (readonly [id: string, ...rest: unknown[]])[]>>;
/** What is different between two looks, for the message of a failure. */
function difference(expected: string | undefined, found: string): string {
  if (!expected) return "The calls do not fit together in any order";
  const [one, other] = [JSON.parse(expected), JSON.parse(found)] as [Look, Look];
  return Object.keys(one).flatMap((part) => [...new Set([...one[part]!, ...other[part]!].map(([id]) => id))].flatMap((id) => {
    const [a, b] = [one, other].map((side) => JSON.stringify(side[part]!.find((item) => item[0] === id)));
    return a === b ? [] : [`${part} ${id}\n  one order: ${a}\n  found:     ${b}`];
  })).join("\n");
}

/** Every document that the calls can lead to when they run one after another, each as a whole. `must` have run, `may` can have. */
function outcomes(doc: CanvasDoc, must: readonly Call[], may: readonly Call[], round: number): string[] {
  const found = must.length === 0 ? [look(doc, round)] : [];
  for (const call of [...must, ...may]) {
    let next: CanvasDoc;
    try {
      ({ doc: next } = applyLayerPatches(doc, call.ops));
    } catch {
      continue;
    }
    if ([...call.named].some(([id, seen]) => lookOfFrame(doc, id) !== seen)) continue;
    found.push(...outcomes(next, must.filter((item) => item !== call), may.filter((item) => item !== call), round));
  }
  return found;
}

/**
 * In each round three agents call at the same moment, on one storage that answers late, sometimes refuses and sometimes loses an
 * answer, while a person colours a layer. After that the document must be what comes out when the calls that were answered with
 * "applied" run one after another in some order, and nothing of the calls that were answered with "nothing was applied".
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("what agents hear is what one call after the other would have done (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  let rough = false;
  const unreliable = (storage: CanvasStorage): CanvasStorage => {
    const write = async <T>(work: () => Promise<T>): Promise<T> => {
      if (rough && random(14) === 0) throw new Error("quota_exceeded");
      const result = await work();
      if (rough && random(40) === 0) throw new Error("storage_failed");
      return result;
    };
    return slow(5, 160, () => random(1000) / 1000)({ ...storage, set: (key, value, options) => write(() => storage.set(key, value, options)), delete: (key, options) => write(() => storage.delete(key, options)) });
  };
  const pages: Page[] = [];
  /** The window that vanishes in this round, and how many more writes to the document it gets through. */
  let fading: { readonly page: number; left: number } | null = null;
  /** A window that has vanished gets no answer any more, and nothing that it sends arrives. */
  const mortal = (i: number) => (storage: CanvasStorage): CanvasStorage => {
    const inner = unreliable(storage);
    const mine = { dead: false };
    const alive = <T>(key: string, work: () => Promise<T>, writes = false): Promise<T> => {
      if (writes && fading?.page === i && key.startsWith("canvas/") && (fading.left -= 1) < 0) mine.dead = true;
      return mine.dead ? new Promise<T>(() => {}) : work().then((value) => (mine.dead ? new Promise<T>(() => {}) : value));
    };
    return {
      ...inner, getWithRev: (key) => alive(key, () => inner.getWithRev(key)), keys: (prefix) => alive(prefix, () => inner.keys(prefix)),
      set: (key, value, options) => alive(key, () => inner.set(key, value, options), true), delete: (key, options) => alive(key, () => inner.delete(key, options), true),
    };
  };
  for (const [i, name] of ["one", "two", "three"].entries()) pages.push(await openPage(cells, name, mortal(i), busyDoc));
  let applied = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    await vi.advanceTimersByTimeAsync(5000);
    const before = (await openPage(cells, "before")).editor.state.doc;
    const { nodes, frames } = before;
    const ids = Object.keys(nodes);
    const choose = (fits: (layer: LayerNode) => boolean) => {
      const found = ids.filter((id) => fits(nodes[id]!));
      return found[random(Math.max(1, found.length))] ?? "gone";
    };
    // All three aim at the same few things.
    const box = choose(({ text, sourceId, instanceOf }) => text === undefined && !sourceId && !instanceOf);
    const other = choose(({ text, sourceId, instanceOf }) => text === undefined && !sourceId && !instanceOf);
    const words = choose(({ text, sourceId }) => text !== undefined && !sourceId);
    const child = choose(({ parentId, sourceId }) => !sourceId && (nodes[parentId ?? ""]?.children.length ?? 0) > 1);
    // If two agents delete a component and its artboard at once, an instance can stay linked to the master that is gone.
    const hasMaster = (id: string) => subtreeIds(nodes, id).some((layer) => nodes[layer]!.component);
    const group = choose(({ id, parentId, children, sourceId }) => parentId !== null && !sourceId && children.length > 0 && !hasMaster(id));
    const [first, second] = [choose(({ id }) => Boolean(frames[id]) && !hasMaster(id)), choose(({ id }) => Boolean(frames[id]) && !hasMaster(id))];
    const call = async (page: Page, who: string): Promise<Call> => {
      const id = `n${round}${who}`;
      const fresh = `f${round}`;
      const node = { id, tag: "div", name: id };
      const kinds: LayerPatchOp[][] = [
        [{ op: "insert", parentId: box, index: random(3), node }],
        [{ op: "insert", parentId: box, node }, { op: "insert", parentId: other, node: { ...node, id: id + "b" } }],
        [{ op: "insert", parentId: box, node }, { op: "delete", nodeId: group }],
        [{ op: "insert", parentId: "page-1", index: random(3), node }],
        [{ op: "insert", parentId: "page-1", node: { ...node, id: fresh } }, { op: "update_text", nodeId: words, text: id }],
        [{ op: "set_link", nodeId: words, linkToArtboardId: random(2) === 0 ? fresh : first }],
        [{ op: "update_text", nodeId: words, text: id }],
        [{ op: "update_style", nodeId: words, styles: { color: "#" + (100 + round) } }, { op: "update_attrs", nodeId: box, attrs: { title: id } }],
        [{ op: "move", nodeId: child, parentId: nodes[child]?.parentId ?? "gone", index: random(4) }],
        [{ op: "move", nodeId: child, parentId: box, index: random(3) }],
        [{ op: "move", nodeId: words, parentId: other }, { op: "update_text", nodeId: words, text: id }],
        [{ op: "delete", nodeId: group }],
        [{ op: "delete", nodeId: words }],
        [{ op: "delete", nodeId: first }],
        [{ op: "delete", nodeId: first }, ...(second === first ? [] : [{ op: "delete", nodeId: second } as const])],
      ];
      const ops = kinds[random(round < 2 ? kinds.length - 2 : kinds.length)]!;
      const now = page.editor.state.doc;
      const named = new Map(random(4) === 0 ? Object.keys(now.frames).map((item) => [item, lookOfFrame(now, item)] as const) : []);
      const answer = await page.patch(ops, named.size > 0 ? Object.fromEntries([...named.keys()].map((item) => [item, now.frames[item]!.rev])) : undefined);
      return { who, ops, named, answer };
    };
    rough = true;
    // The window of the person stays. What they have done and not stored yet would be gone with it.
    fading = random(5) === 0 ? { page: 1 + random(2), left: random(5) } : null;
    const colour = `#${(0x100000 + round * 4096 + seed).toString(16)}`;
    // A person saves one artboard at a time. So an instance can keep a layer that leaves its master at the same moment.
    const withInstance = new Set(Object.keys(frames).filter((id) => subtreeIds(nodes, id).some((layer) => nodes[layer]!.instanceOf || nodes[layer]!.component)).flatMap((id) => subtreeIds(nodes, id)));
    const painted = choose(({ id }) => !withInstance.has(id));
    const calls = pages.map(async (page, i) => {
      await vi.advanceTimersByTimeAsync(0);
      await new Promise((resolve) => setTimeout(resolve, random(200)));
      return call(page, "abc"[i]!);
    });
    const painting = new Promise<Call | null>((resolve) => setTimeout(() => {
      const ops = [{ op: "update_attrs", nodeId: painted, attrs: { lang: colour } }] as const;
      const done = random(2) === 0 && pages[0]!.editor.state.doc.nodes[painted] ? pages[0]!.editor.edit(ops, "Person") : null;
      resolve(done ? { who: "person", ops, named: new Map(), answer: { ok: true } } : null);
    }, random(300)));
    const all = await finish(Promise.all(calls), 600_000);
    const person = await finish(painting);
    rough = false;
    if (fading) {
      const { page } = fading;
      pages[page]!.sync.stop();
      fading = null;
      await vi.advanceTimersByTimeAsync(20_000);
      pages[page] = await openPage(cells, "abc"[page]! + round, mortal(page));
    }
    await vi.advanceTimersByTimeAsync(30_000);
    const after = (await openPage(cells, "after")).editor.state.doc;
    const story = () => JSON.stringify(all.map(({ who, ops, named, answer }) => ({ who, ops, guarded: named.size > 0, answer: answer.ok ? "applied" : answer.code + ": " + answer.message })), null, 1) + (person ? JSON.stringify(person.ops) : "");
    for (const { answer } of all) expect(["conflict", "not_saved", "unconfirmed", "partly_saved", "not_found", "invalid_target", "invalid_args", "id_in_use", undefined], JSON.stringify(answer)).toContain(answer.code);
    const open = all.filter(({ answer }) => answer.code === "unconfirmed" || answer.code === "partly_saved");
    applied += all.filter(({ answer }) => answer.ok).length;
    // If someone deletes the layer that the person colours, either can happen. If nobody knows what became of a change, the document
    // holds all of it or nothing. Only if the answer says that it stayed in part it need not be there as a whole.
    if (!all.some(({ answer }) => answer.code === "partly_saved")) {
      const possible = outcomes(before, all.filter(({ answer }) => answer.ok), [...open, ...(person ? [person] : [])], round);
      expect(possible.includes(look(after, round)), `round ${round}: no order of the calls leads to this\n${difference(possible[0], look(after, round))}\n${story()}`).toBe(true);
    }
    expect(pages.slice(1).flatMap(({ editor }) => editor.state.conflicts), "copies of an agent's change").toEqual([]);
    for (const { editor } of pages) {
      expect(treeProblems(editor.state.doc)).toEqual([]);
      expect(look(editor.state.doc), `round ${round}: a page shows something else\n${story()}`).toBe(look(after));
    }
    // The revision of an answer is the one that the same page takes next, unless someone else has changed the artboard since.
    for (const [i, { answer }] of all.entries()) {
      // What is taken back has been there for a moment too.
      if (!answer.ok || all.some((item) => item.answer !== answer && !["not_found", "invalid_target", "invalid_args"].includes(item.answer.code ?? ""))) continue;
      for (const [id, rev] of Object.entries(answer.value.rev as Record<string, number>)) {
        if (person && (lookOfFrame(after, id).includes(colour) || lookOfFrame(before, id) === lookOfFrame(after, id))) continue;
        expect(pages[i]!.editor.state.doc.frames[id]?.rev, `revision of ${id} after ${story()}`).toBe(rev);
      }
    }
  }
  expect(applied).toBeGreaterThan(2);
});

