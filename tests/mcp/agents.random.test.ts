import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp, LoosePatchOp } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import { saveStatusOf } from "../../src/state/editor.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { canEditText } from "../../src/interaction/textEdit.ts";
import { busyDoc, type Fact, factsOf, notePlaces, readBy, stillOpen, type View, viewOfCopy } from "../facts.ts";
import { treeProblems } from "../helpers.ts";
import { type Answer, finish, openPage, type Page, slow, typeInto } from "../page.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Whether a layer is in `root`. */
const isIn = ({ nodes }: CanvasDoc, id: string, root: string): boolean => id === root || (nodes[id]?.parentId ? isIn({ nodes } as CanvasDoc, nodes[id].parentId, root) : false);

/** What the operations make of a document. Nothing if they do not fit. */
function attempt(doc: CanvasDoc, ops: readonly (LayerPatchOp | LoosePatchOp)[]): CanvasDoc {
  try {
    const after = applyLayerPatches(doc, ops, { references: true }).doc;
    // While a change of two artboards is on its way, an instance can differ from its component for a moment and does not follow it.
    // What is taken out of the component leaves the instance all the same, because the call works on the finished version.
    const masterOf = (id: string): string | undefined => after.nodes[id]?.instanceOf ?? (after.nodes[id]?.parentId ? masterOf(after.nodes[id].parentId) : undefined);
    const isLeft = ({ id, sourceId }: LayerNode) => {
      const master = sourceId && masterOf(id);
      return Boolean(master && isIn(doc, sourceId, master) && !isIn(after, sourceId, master));
    };
    return { ...after, nodes: Object.fromEntries(Object.entries(after.nodes).filter(([, node]) => !isLeft(node))) };
  } catch {
    return doc;
  }
}

const SEEDS = Number(process.env.AGENT_SEEDS ?? 30);
const FIRST = Number(process.env.AGENT_FIRST ?? 1);

/**
 * Three pages on one storage that answers late, sometimes loses an answer and sometimes refuses. On each page an agent works,
 * and on two of them a person too, who also types. Every answer must be true: what was applied is there, what was refused is
 * not. The finished words of a person are shown, unless someone who saw them has replaced them or deleted the layer. If the
 * layer went away while they typed, a copy has the words. And whatever else a person has done is in the document or in a copy, unless
 * someone who saw it has changed it.
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("answers of three agents beside two people are true (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  /** Every write of an artboard that has reached the storage. */
  const log: { readonly by: string; readonly was: string | null; readonly value: string | null }[] = [];
  const last = new Map<string, string | null>();
  cells.listeners.add(({ key, source }) => {
    const { value } = cells.cells.get(key)!;
    if (key.startsWith("canvas/frame/")) log.push({ by: source, was: last.get(key) ?? null, value });
    last.set(key, value);
  });
  let rough = false;
  const unreliable = (storage: CanvasStorage): CanvasStorage => {
    const write = async <T>(work: () => Promise<T>): Promise<T> => {
      if (rough && random(25) === 0) throw new Error("quota_exceeded");
      const result = await work();
      if (rough && random(12) === 0) {
        // Whoever waits for the answer learns late that there is none. Others can have built on the record by then.
        await new Promise((resolve) => setTimeout(resolve, random(2) * random(3000)));
        throw new Error("storage_failed");
      }
      return result;
    };
    return slow(5, 160, () => random(1000) / 1000)({ ...storage, set: (key, value, options) => write(() => storage.set(key, value, options)), delete: (key, options) => write(() => storage.delete(key, options)) });
  };
  const pages: Page[] = [];
  const names = ["one", "two", "three"];
  for (const name of names) pages.push(await openPage(cells, name, unreliable, busyDoc));
  rough = true;
  const answers: { readonly id: string; readonly ops: readonly (LayerPatchOp | LoosePatchOp)[]; readonly answer: Answer }[] = [];
  /** Layers that someone has asked to delete, with everything that was in them on any page. */
  const deleted = new Set<string>();
  const inside = (id: string) => {
    const found = new Set([id]);
    for (const { editor } of pages) {
      const { nodes } = editor.state.doc;
      for (const layer in nodes) for (let at: string | null = layer; at; at = nodes[at]?.parentId ?? null) if (at === id) found.add(layer);
    }
    return found;
  };
  const calls: Promise<void>[] = [];
  const typing = new Map<Page, ReturnType<typeof typeInto>>();
  /** The finished words that nobody has replaced knowingly, with their layer. */
  const words = new Map<string, string>();
  const textsOf = (page: Page) => new Map([...words].filter(([word, id]) => page.editor.state.doc.nodes[id]?.text === word));
  /** Takes the words off the list that `seen` had and `page` does not show any more. */
  const settleWords = (seen: ReadonlyMap<string, string>, left: (word: string, id: string) => boolean) => {
    for (const [word, id] of seen) if (words.has(word) && !left(word, id)) words.delete(word);
  };
  for (const { editor } of pages) {
    const adopt = editor.adopt.bind(editor);
    editor.adopt = (doc, changed, replaced) => {
      adopt(doc, changed, replaced);
      // Undo in one window is no place for the words of another person. Only what an agent has set may be there.
      for (const { theirs: { text = "" }, fields } of replaced ?? []) expect(fields.includes("text") && words.has(text), text).toBe(false);
    };
  }
  let facts: Fact[] = [];
  const gone = new Set<string>();
  /** The layer that an agent is just moving in a window. */
  const flying = new Map<Page, string>();
  /** The window in which a person has done something, and the layer that they have moved by it. */
  const madeIn = new Map<Fact, { readonly page: Page; readonly moved: string | undefined }>();
  /** Notes what a person does in this step. */
  const asPerson = (page: Page, step: () => void, moved?: string) => {
    const before = page.editor.state.doc;
    step();
    const after = page.editor.state.doc;
    for (const id in before.nodes) {
      if (after.nodes[id]) continue;
      gone.add(id);
      // Undo can take away what an agent has put in.
      deleted.add(id);
    }
    const read = readBy(page.sync);
    // An undo that leads back to what is stored leaves nothing to save.
    const made = factsOf(before, after, moved).filter((fact) => !read.some((view) => fact.holds(view)));
    for (const fact of made) madeIn.set(fact, { page, moved });
    facts = [...stillOpen(facts, before, after, read), ...made];
  };
  const finishTyping = (page: Page, open: ReturnType<typeof typeInto>) => {
    typing.delete(page);
    settleWords(textsOf(page), (_word, layer) => layer !== open.id);
    if (page.editor.typedLayer()) words.set(open.words(), open.id);
    asPerson(page, () => open.finish());
  };
  for (let i = 0; i < 40; i += 1) {
    const page = pages[random(3)]!;
    const ids = Object.keys(page.editor.state.doc.nodes);
    const pick = () => ids[random(Math.max(1, ids.length))] ?? "page-1";
    const id = `n${seed}-${i}`;
    const marked = { op: "insert", parentId: pick(), node: { tag: "div", name: id, attrs: { title: id } } } as const;
    const { nodes: layers } = page.editor.state.doc;
    const choose = (fits: (layer: LayerNode) => boolean) => {
      const found = ids.filter((item) => fits(layers[item]!));
      return found[random(Math.max(1, found.length))] ?? "gone";
    };
    const sibling = choose(({ parentId }) => (layers[parentId ?? ""]?.children.length ?? 0) > 1);
    const list = layers[layers[sibling]?.parentId ?? ""];
    const reorder = { op: "move", nodeId: sibling, parentId: list?.id ?? "gone", index: random(list?.children.length ?? 1) } as const;
    const group = choose(({ parentId, children }) => parentId !== null && children.length > 0);
    const own = choose(({ sourceId, text }) => Boolean(sourceId) && text !== undefined);
    const remove = { op: "delete", nodeId: pick() } as const;
    const kinds: LayerPatchOp[][] = [
      [marked], [marked], [marked, { op: "insert", parentId: pick(), node: { tag: "div", name: `${id}-b`, attrs: { title: `${id}-b` } } }],
      [{ op: "move", nodeId: pick(), parentId: pick(), index: random(3) }], [{ op: "update_style", nodeId: pick(), styles: { color: `#${100 + i}` } }], [{ ...marked, parentId: "page-1" }], [remove],
      [{ op: "update_text", nodeId: pick(), text: `agent ${id}` }], [reorder], [reorder], [{ op: "delete", nodeId: group }], [{ op: "update_text", nodeId: own, text: `own ${id}` }],
    ];
    const person = page !== pages[2] && random(3) === 0;
    // Now and then a person moves the very layer that an agent in the same window is just moving.
    const rival = person ? flying.get(page) ?? "" : "";
    const places = layers[layers[rival]?.parentId ?? ""]?.children.length ?? 0;
    const plain: LayerPatchOp[] = places > 1 && random(2) === 0 ? [{ op: "move", nodeId: rival, parentId: layers[rival]!.parentId!, index: random(places) }] : kinds[random(kinds.length)]!;
    const seen = textsOf(page);
    const open = typing.get(page);
    if (person && open) {
      open.write(`person ${id}`);
      if (random(3) > 0) finishTyping(page, open);
    } else if (person && random(2) === 0) {
      const layer = ids.find((item) => canEditText(page.editor.state.doc, item) && random(3) === 0);
      if (layer) typing.set(page, typeInto(page, layer));
    } else if (person) {
      const [first] = plain;
      const taken = first?.op === "delete" ? inside(first.nodeId) : null;
      asPerson(page, () => {
        if (random(6) === 0) page.editor.undo();
        else if (page.editor.edit(plain, "Person") && taken) for (const layer of taken) deleted.add(layer);
      }, first?.op === "move" ? first.nodeId : undefined);
      const now = textsOf(page);
      settleWords(seen, (word) => now.has(word));
    } else {
      // Only agents name layers by their words, several at once, or put new content in the place of a layer.
      const nameOf = (layer: string) => layers[layer]?.name ?? "nobody";
      const loose: LoosePatchOp[][] = [
        [{ op: "update", find: { name: nameOf(pick()) }, styles: { color: `#${100 + i}` } }], [{ op: "update_style", nodeIds: [pick(), pick(), pick()], styles: { color: `#${100 + i}` } }],
        [{ op: "insert", find: { name: nameOf(group) }, node: marked.node }], [{ op: "replace", nodeId: group, node: { html: `<div><p>agent ${id}</p><use-layer id="${layers[group]?.children[0] ?? "gone"}"/></div>` } }],
      ];
      const ops: readonly (LayerPatchOp | LoosePatchOp)[] = random(4) === 0 ? loose[random(loose.length)]! : plain;
      const [first] = ops;
      const target = first?.op === "delete" || first?.op === "replace" ? first.nodeId! : null;
      const gone = target === null ? null : inside(target);
      // What the agent could see when it called, and what it has made of that.
      const before = page.editor.state.doc;
      const known = readBy(page.sync);
      const earlier = new Set(facts);
      if (first?.op === "move") flying.set(page, first.nodeId!);
      const [since, name] = [log.length, names[pages.indexOf(page)]!];
      calls.push(page.patch(ops).then((answer) => {
        answers.push({ id, ops, answer });
        flying.delete(page);
        if (gone && (answer.ok || answer.code === "unconfirmed" || answer.code === "partly_saved")) for (const layer of [...gone, ...inside(target!)]) deleted.add(layer);
        const done = answer.ok || answer.code === "unconfirmed" || answer.code === "partly_saved";
        if (!done) return;
        const after = attempt(before, ops);
        // An agent that puts a layer somewhere on purpose ends the order that was stored there. An order that came later is not its to end.
        const moved = new Set(ops.flatMap((op) => (op.op === "move" ? [op.nodeId!] : [])));
        const mine = log.slice(since).filter(({ by }) => by === name);
        /** A call that is not stored as a whole ends only what its own writes have taken away, or what they have stored differently. */
        const isTaken = (fact: Fact) => answer.ok || mine.some(({ was, value }) => {
          const now = value ? viewOfCopy(value) : null;
          return now && fact.holds(now) ? false : Boolean((was && fact.holds(viewOfCopy(was))) || now?.nodes[fact.id]);
        });
        const isEnded = (fact: Fact) => (fact.pair?.some((id) => moved.has(id)) || moved.has(fact.place ?? "")) && mine.some(({ was, value }) => Boolean(was && value) && fact.holds(viewOfCopy(was!)) && !fact.holds(viewOfCopy(value!)));
        // While it was on its way, a person has put another layer of the same list somewhere in this window. Both have moved then, and of two
        // that were put at the same place only one can be the first.
        const isBeside = (fact: Fact) => answer.ok && !earlier.has(fact) && madeIn.get(fact)?.page === page && !moved.has(madeIn.get(fact)!.moved ?? "") && (fact.pair?.filter((id) => moved.has(id)).length === 1);
        // What a person has done in this window since the call is nothing that the agent could end, unless it leads back to what it saw.
        const isLater = (fact: Fact) => !earlier.has(fact) && madeIn.get(fact)?.page === page && !fact.holds(before);
        const open = new Set(stillOpen(facts, before, after, known));
        facts = facts.filter((fact) => (open.has(fact) || !isTaken(fact) || isLater(fact)) && !isEnded(fact) && !isBeside(fact));
        settleWords(seen, (word, layer) => after.nodes[layer]?.text === word);
      }));
    }
    // Now and then all windows save at the same moment.
    if (random(5) === 0) for (const { sync } of pages) void sync.flush();
    await vi.advanceTimersByTimeAsync(random(500));
    for (const [{ editor }, { id: layer }] of typing) expect(editor.state.doc.nodes[layer]?.children, "the layer stays while someone types in it").toEqual([]);
  }
  await finish(Promise.all(calls), 600_000);
  rough = false;
  for (const [page, open] of [...typing]) finishTyping(page, open);
  await vi.advanceTimersByTimeAsync(120_000);

  const fresh = await openPage(cells, "fresh");
  const { nodes } = fresh.editor.state.doc;
  // The instances of a component show a new layer of their master too, under an ID that is made of two.
  const shown = (mark: string) => Object.values(nodes).filter((node) => node.attrs.title === mark && !node.id.includes("-")).length;
  const copies = [...cells.cells].flatMap(([key, { value }]) => (key.startsWith("conflict/") && value !== null ? [value] : []));
  const marked = new Set([...cells.cells].flatMap(([key, { value }]) => (/^(canvas\/frame|conflict)\//.test(key) && value !== null ? JSON.parse(value).nodes.map((node: LayerNode) => node.attrs.title) : [])));
  for (const { ops, answer } of answers) {
    expect(["conflict", "not_saved", "unconfirmed", "partly_saved", "not_found", "invalid_target", "ambiguous", ...(ops[0]?.op === "replace" ? ["split_needed"] : []), undefined], JSON.stringify(answer)).toContain(answer.code);
    const marks = ops.flatMap((op) => (op.op === "insert" && op.node && "attrs" in op.node ? [String(op.node.attrs!.title)] : []));
    for (const [n, mark] of marks.entries()) {
      expect(shown(mark), `${mark} is there twice: ${JSON.stringify(answer)}`).toBeLessThanOrEqual(1);
      if (answer.ok && !deleted.has(answer.value.created[n])) expect(shown(mark), `${mark} was applied`).toBe(1);
      if (!answer.ok && answer.code !== "unconfirmed" && answer.code !== "partly_saved") expect(marked.has(mark), `${mark} was refused with ${answer.code}`).toBe(false);
    }
  }
  expect(answers.filter(({ answer }) => answer.ok).length).toBeGreaterThan(5);
  const visible = [...Object.values(nodes).map(({ text }) => text), ...copies].join("\n");
  expect([...words].filter(([word]) => !visible.includes(word)), "lost words").toEqual([]);
  const places = new Map<string, Set<string>>();
  for (const { value } of log) if (value) notePlaces(places, value);
  // Whoever takes a layer to another artboard after its new place in the list was stored has gone further, also without knowing of that.
  const isStoredPlace = (fact: Fact) => fact.place !== undefined && log.some(({ value }) => value !== null && fact.holds(viewOfCopy(value)));
  const shownIn: View[] = [fresh.editor.state.doc, ...copies.map((value) => viewOfCopy(value, places))];
  const cameBack = (fact: Fact) => fact.pair?.some((id) => gone.has(id) || deleted.has(id)) ?? false;
  expect(facts.filter((fact) => !cameBack(fact) && !isStoredPlace(fact) && !shownIn.some((view) => fact.holds(view))).map(({ name }) => name), "lost without a word").toEqual([]);
  expect(pages[2]!.editor.state.conflicts, "copies in the window that only an agent uses").toEqual([]);
  for (const { editor } of pages) {
    expect(treeProblems(editor.state.doc)).toEqual([]);
    expect(saveStatusOf(editor.state)).toEqual({ state: "saved" });
    expect(Object.keys(editor.state.doc.nodes).sort()).toEqual(Object.keys(nodes).sort());
  }
});
