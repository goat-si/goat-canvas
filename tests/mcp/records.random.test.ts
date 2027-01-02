import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { brokenLocks } from "../../src/core/locks.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { ancestorsOf, rootIdOf, subtreeIds } from "../../src/core/tree.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp, LoosePatchOp } from "../../src/core/types.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { readDocument } from "../../src/storage/syncRecords.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { busyDoc } from "../facts.ts";
import { treeProblems } from "../helpers.ts";
import { type Answer, copiesIn, finish, openPage, type Page, slow } from "../page.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SEEDS = Number(process.env.RECORD_SEEDS ?? 40);
const FIRST = Number(process.env.RECORD_FIRST ?? 1);
const ROUNDS = 10;
const FRAME = "canvas/frame/";
const INDEX = "canvas/index";

/** One write that has reached the storage. */
interface Write {
  readonly by: string;
  readonly key: string;
  readonly was: string | null;
  readonly value: string | null;
  /** Everything that was stored right before it. */
  readonly before: ReadonlyMap<string, string>;
}
interface Call {
  readonly who: string;
  readonly ops: readonly (LayerPatchOp | LoosePatchOp)[];
  /** Whether agents do this all the time, so that it must never be refused as a whole. Then these are the layers that it touches. */
  readonly common: readonly string[] | null;
  /** Missing for a window that has vanished. */
  readonly answer: Answer | null;
  /** Everything that was stored when the call was made. */
  readonly start: ReadonlyMap<string, string>;
  readonly writes: readonly Write[];
}

const nodesOf = (value: string | null): LayerNode[] => (value === null ? [] : JSON.parse(value).nodes);
/** What people see of a layer. Revisions, counts of moves and notes of edits are not part of it. */
const lookOf = ({ id, tag, name, parentId, children, text, styles, attrs, hidden, locked, linkToArtboardId, component }: LayerNode) =>
  JSON.stringify([id, tag, name, parentId, children, text, Object.entries(styles).sort(), Object.entries(attrs).sort(), hidden, locked, linkToArtboardId, component]);
const isDerived = (node: LayerNode) => Boolean(node.instanceOf ?? node.sourceId);

async function docOf(values: ReadonlyMap<string, string>): Promise<CanvasDoc> {
  const cells = new MemoryCells();
  for (const [key, value] of values) cells.cells.set(key, { value, rev: 1 });
  return (await readDocument(memoryStorage(cells))).result.doc;
}

/** Links and instances without their target. What an instance has taken over from its component counts there. */
const danglingIn = ({ nodes, frames }: CanvasDoc) => Object.values(nodes).flatMap(({ id, sourceId, linkToArtboardId, instanceOf }) => [
  ...(linkToArtboardId && !frames[linkToArtboardId] && nodes[sourceId ?? ""]?.linkToArtboardId !== linkToArtboardId ? [`${id} links to nothing`] : []), ...(instanceOf && !nodes[instanceOf]?.component ? [`${id} has no component`] : []),
]);

/** All links to nothing in the records. Another stored version of the layer can hide one until that is gone. */
const deadLinksIn = (values: ReadonlyMap<string, string>) => [...values].flatMap(([key, value]) => (key.startsWith(FRAME) ? nodesOf(value) : []))
  .flatMap(({ id, linkToArtboardId }) => (linkToArtboardId && !values.has(FRAME + linkToArtboardId) ? [`${id} links to nothing`] : []));

/** The IDs that the new layers got. Each has the name under which the agent has made it. */
function idsOf(writes: readonly Write[]): Map<string, string> {
  const layers = writes.filter(({ key }) => key.startsWith(FRAME)).flatMap(({ value }) => nodesOf(value)).filter((node) => !isDerived(node));
  return new Map(layers.flatMap(({ id }) => (/^n\d+[abc][xyz]?-[0-9a-z]{12}$/.test(id) ? [[id.slice(0, id.indexOf("-")), id] as const] : [])));
}

/** The layers in which the record is not what the operations make of the artboard `id` in the document `values`. */
async function differences(id: string, values: ReadonlyMap<string, string>, ops: Call["ops"], ids: ReadonlyMap<string, string>, { value }: Write, here: ReadonlySet<string>): Promise<string[]> {
  const before = await docOf(values);
  let after: CanvasDoc;
  try {
    const result = applyLayerPatches(before, ops, { references: true, ownId: (wanted, _index, isTaken) => ids.get(wanted) ?? (isTaken ? null : wanted) });
    ({ doc: after } = result);
    if (brokenLocks(before, after, result).length > 0) return ["something locked was changed"];
  } catch {
    return ["the operations do not fit"];
  }
  const layers = after.frames[id] ? subtreeIds(after.nodes, id).map((layer) => after.nodes[layer]!) : [];
  if ((value === null) !== (layers.length === 0)) return [value === null ? "it is gone" : "it is still there"];
  const found = new Map(nodesOf(value).map((node) => [node.id, node]));
  // A copy and a layer from HTML get an ID by chance, so those are compared by what they show and where they are.
  const chosen = new Set(ids.values());
  const isNamed = (layer: string) => before.nodes[layer] !== undefined || chosen.has(layer);
  const nameless = (layer: string) => (isNamed(layer) ? layer : "new");
  const look = (node: LayerNode) => lookOf({ ...node, id: nameless(node.id), parentId: node.parentId && nameless(node.parentId), children: node.children.map(nameless) });
  const fresh = (nodes: readonly LayerNode[]) => nodes.filter((node) => !isNamed(node.id) && !isDerived(node)).map(look).sort().join("\n");
  const different = layers.filter((node) => !isDerived(node) && isNamed(node.id)).filter((node) => {
    const there = found.get(node.id);
    if (!there) return true;
    // A layer that comes from another artboard can have layers inside that this one has a newer version of.
    if (!here.has(node.id) && before.nodes[node.id]) return look({ ...there, children: [] }) !== look({ ...node, children: [] });
    return look(there) !== look(node) && !node.children.some((child) => isDerived(after.nodes[child]!));
  });
  // What else is stored there is shown in another artboard, whose own version is older.
  return [
    ...different.map((node) => node.id), ...(fresh(layers) === fresh([...found.values()]) ? [] : ["new layers"]),
    ...[...found.values()].filter((node) => !isDerived(node) && isNamed(node.id) && !after.nodes[node.id]).map((node) => node.id),
  ];
}

/**
 * Checks each write of a call against the promise: the record holds the whole effect that the operations have on it, made on the very
 * version that was stored before, and nothing else.
 */
async function wrongWrites({ ops, writes, answer, start }: Call, log: readonly Write[]): Promise<string[]> {
  const wrong: string[] = [];
  const ids = new Map([...Object.entries<string>(answer?.value?.ids ?? answer?.details?.ids ?? {}), ...idsOf(writes)]);
  const seen = new Map<string, Write>();
  for (const write of writes) {
    const { key, value, was } = write;
    const earlier = seen.get(key);
    seen.set(key, write);
    if (!key.startsWith(FRAME)) continue;
    const id = key.slice(FRAME.length);
    if (earlier) {
      // Only a new artboard is stored twice, if someone else has taken its place on the page meanwhile.
      const placed = (text: string | null) => JSON.stringify({ ...JSON.parse(text!), frame: { ...JSON.parse(text!).frame, x: 0, y: 0, rev: 0 } });
      if (earlier.was !== null || value === null || placed(value) !== placed(was)) wrong.push(`${key} was written twice`);
      continue;
    }
    // What the call itself has stored before this does not count. The operations run on the document without it.
    const base = new Map(write.before);
    for (const [other, { was: old }] of seen) if (other !== key) old === null ? base.delete(other) : base.set(other, old);
    // A layer can be on its way to another artboard. A window that has not heard of that yet still shows it here.
    const here = new Set(nodesOf(was).map((node) => node.id));
    const only = (values: ReadonlyMap<string, string>) => new Map([...values].map(([other, text]) => {
      if (other === key || !other.startsWith(FRAME)) return [other, text] as const;
      const record = JSON.parse(text);
      return [other, JSON.stringify({ ...record, nodes: record.nodes.filter((node: LayerNode) => node.parentId === null || !here.has(node.id)) })] as const;
    }));
    // Of the other artboards it knows a version that is not older than the call.
    const old = new Map(start);
    if (was === null) old.delete(key);
    else old.set(key, was);
    const complaints: string[][] = [];
    const compare = async (values: ReadonlyMap<string, string>) => void complaints.push(await differences(id, values, ops, ids, write, here));
    for (const values of [base, only(base), old, only(old)]) await compare(values);
    // It can also have met the others in between. And what they have stored shortly before the call it can hear of later.
    if (complaints.every((list) => list.length > 0)) for (const { before } of log.slice(0, log.indexOf(write))) {
      const between = new Map(before);
      if (was === null) between.delete(key);
      else between.set(key, was);
      for (const [other, { was: mine }] of seen) if (other !== key) mine === null ? between.delete(other) : between.set(other, mine);
      await compare(between);
    }
    const all = complaints.map((list) => new Set(list));
    // Each layer must be as one of them says.
    for (const layer of all[0]!) if (all.every((list) => list.has(layer))) wrong.push(`${key}: ${layer}`);
  }
  return wrong;
}

/**
 * In each round up to three agents call at the same moment, on one storage that answers late, sometimes refuses and sometimes loses an
 * answer. Now and then a window vanishes in the middle of its call. A person colours layers. Every write of an agent must hold exactly
 * what its operations do with that artboard, every answer must say what has become of each artboard, and nothing may be written once the
 * answer is given. If only one agent is at work, the stored document must be valid after each single write.
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("each artboard is stored as a whole or not at all, and the answer says which (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  const values = () => new Map([...cells.cells].flatMap(([key, { value }]) => (value === null ? [] : [[key, value] as const])));
  let log: Write[] = [];
  let last = values();
  cells.listeners.add(({ key, source }) => {
    const value = cells.cells.get(key)!.value;
    log.push({ by: source, key, was: last.get(key) ?? null, value, before: last });
    last = values();
  });
  let rough = false;
  /** The storage takes so long that not every call is done within its 10 seconds. */
  let sluggish = false;
  /** The storage loses many of its answers. */
  let forgetful = false;
  /** Pages whose last call was answered. Nothing may leave them any more. */
  const answered = new Set<string>();
  const late: string[] = [];
  /** What the storage has answered last to each page that wanted to write a record in this round. */
  const lastReplies = new Map<string, string>();
  const unreliable = (storage: CanvasStorage): CanvasStorage => {
    const write = async <T>(work: () => Promise<T>): Promise<T> => {
      if (rough && random(16) === 0) throw new Error("quota_exceeded");
      if (sluggish) await new Promise((resolve) => setTimeout(resolve, random(2) * random(4500)));
      const result = await work();
      if (sluggish) await new Promise((resolve) => setTimeout(resolve, random(2) * random(4500)));
      if (rough && random(forgetful ? 4 : 25) === 0) {
        // Whoever waits for the answer learns late that there is none. Others can have built on the record by then.
        await new Promise((resolve) => setTimeout(resolve, random(2) * random(3000)));
        throw new Error("storage_failed");
      }
      return result;
    };
    return slow(5, 160, () => random(1000) / 1000)({ ...storage, set: (key, value, options) => write(() => storage.set(key, value, options)), delete: (key, options) => write(() => storage.delete(key, options)) });
  };
  let fading: { readonly page: number; left: number } | null = null;
  const mortal = (name: string, i: number) => (storage: CanvasStorage): CanvasStorage => {
    const inner = unreliable(storage);
    let dead = false;
    const alive = <T>(key: string, work: () => Promise<T>, writes = false): Promise<T> => {
      if (writes && key.startsWith("canvas/")) {
        if (answered.has(name)) late.push(`${name} ${key}`);
        if (fading?.page === i && (fading.left -= 1) < 0) dead = true;
      }
      const reply = dead ? new Promise<T>(() => {}) : work().then((value) => (dead ? new Promise<T>(() => {}) : value));
      const note = (code: string) => void (writes && lastReplies.set(`${name} ${key}`, code));
      reply.then(() => note("stored"), (error) => note(error.message));
      return reply;
    };
    return {
      ...inner, getWithRev: (key) => alive(key, () => inner.getWithRev(key)), keys: (prefix) => alive(prefix, () => inner.keys(prefix)),
      set: (key, value, options) => alive(key, () => inner.set(key, value, options), true), delete: (key, options) => alive(key, () => inner.delete(key, options), true),
    };
  };
  const pages: Page[] = [];
  const names = ["one", "two", "three"];
  for (const [i, name] of names.entries()) pages.push(await openPage(cells, name, mortal(name, i), busyDoc));
  const person = await openPage(cells, "person", slow(5, 160, () => random(1000) / 1000));
  const copies = new Set<string>();
  let needless = 0;
  /** The layers that the person has coloured. */
  const colours = new Map<string, string>();
  let applied = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    await vi.advanceTimersByTimeAsync(5000);
    const { nodes, frames } = (await openPage(cells, "before")).editor.state.doc;
    const ids = Object.keys(nodes);
    const inMaster = ({ nodes: all }: CanvasDoc, id: string) => all[id] !== undefined && [all[id]!, ...ancestorsOf({ nodes: all } as CanvasDoc, id)].some(({ component }) => component);
    const choose = (fits: (layer: LayerNode) => boolean) => {
      const found = ids.filter((id) => fits(nodes[id]!));
      return found[random(Math.max(1, found.length))] ?? "gone";
    };
    const isBox = ({ text, sourceId, instanceOf }: LayerNode) => text === undefined && !sourceId && !instanceOf;
    const homeOf = (id: string) => rootIdOf({ ...person.editor.state.doc, nodes, frames }, id);
    // All aim at the same few things.
    const [box, other] = [choose(isBox), choose(isBox)];
    const words = choose(({ text, sourceId }) => text !== undefined && !sourceId);
    const child = choose(({ parentId, sourceId }) => !sourceId && (nodes[parentId ?? ""]?.children.length ?? 0) > 1);
    const group = choose(({ parentId, children, sourceId }) => parentId !== null && !sourceId && children.length > 0);
    const master = choose(({ component }) => Boolean(component));
    const copy = choose((layer) => isDerived(layer));
    const shut = choose(({ locked }) => Boolean(locked));
    const changed = choose(({ overrides }) => Boolean(overrides?.length));
    const plain = choose(({ component, instanceOf, sourceId, children, parentId }) => parentId !== null && !component && !instanceOf && !sourceId && children.length > 0);
    const [first, second] = [choose(({ id }) => Boolean(frames[id])), choose(({ id }) => Boolean(frames[id]))];
    const away = choose((node) => node.parentId !== null && !node.sourceId && homeOf(node.id) !== homeOf(box));
    const back = choose((node) => node.parentId !== null && !node.sourceId && homeOf(node.id) === homeOf(box) && node.id !== box);
    const call = async (i: number): Promise<Call> => {
      const id = `n${round}${"abc"[i]!}`;
      const node = (name: string, children: readonly string[] = []) => ({ id: name, name, tag: "div", children: children.map((item) => ({ id: item, name: item, tag: "div" })) });
      const insert = (parentId: string, name: string, children?: readonly string[]): LayerPatchOp => ({ op: "insert", parentId, node: node(name, children) });
      const link = (nodeId: string, linkToArtboardId: string): LayerPatchOp => ({ op: "set_link", nodeId, linkToArtboardId });
      const nameOf = (layer: string) => nodes[layer]?.name ?? "nobody";
      const color = "#" + (200 + round);
      const kinds: readonly (readonly [boolean, readonly (LayerPatchOp | LoosePatchOp)[]])[] = [
        [true, [{ op: "insert", parentId: box, index: random(3), node: node(id) }]],
        [true, [insert(box, id), insert(other, id + "x")]],
        [true, [insert("page-1", id, [id + "x"])]],
        [true, [insert("page-1", id), insert("page-1", id + "x"), insert("page-1", id + "y")]],
        [true, [insert("page-1", id, [id + "x"]), insert("page-1", id + "y"), link(id + "x", id + "y")]],
        [true, [insert("page-1", id), link(words, id)]],
        [true, [{ op: "update_text", nodeId: words, text: id }]],
        [true, [{ op: "update_style", nodeId: words, styles: { color: "#" + (100 + round) } }, { op: "update_attrs", nodeId: box, attrs: { title: id } }]],
        [true, [{ op: "move", nodeId: child, parentId: nodes[child]?.parentId ?? "gone", index: random(4) }]],
        [true, [{ op: "move", nodeId: away, parentId: box, index: random(3) }]],
        [true, [{ op: "move", nodeId: away, parentId: box }, { op: "rename", nodeId: away, name: id }, insert(other, id)]],
        [true, [{ op: "delete", nodeId: words }]],
        [true, [link(words, first)]],
        [false, [{ op: "toggle", nodeId: words, locked: true }]],
        [false, [{ op: "toggle", nodeId: box, locked: true }]],
        ...[0, 1, 2].map(() => [false, [{ op: "toggle", nodeId: shut, locked: false }, { op: "update_attrs", nodeId: shut, attrs: { title: id } }]] as const),
        // By name, in lists, and with IDs of the same call in every place.
        [true, [{ op: "update", find: { name: nameOf(words) }, styles: { color }, attrs: { title: id } }]],
        [true, [{ op: "rename", nodeId: words, name: nameOf(child) }]],
        [true, [{ op: "update_style", nodeIds: [words, away, child], styles: { color } }]],
        [true, [{ op: "update", find: { name: nameOf(words), in: homeOf(words) ?? "gone" }, all: true, attrs: { title: id } }]],
        [true, [insert(box, id, [id + "x"]), { op: "update", find: id + "x", styles: { color } }, { op: "insert", find: { name: id }, node: node(id + "y") }, { op: "update", nodeIds: [id, words], attrs: { title: id } }]],
        [true, [insert("page-1", id), { op: "duplicate", nodeId: words, as: "copy" }, { op: "update", nodeId: "@copy", name: id + " copy", linkToArtboardId: id }]],
        [false, [{ op: "replace", nodeId: plain, node: { html: `<div><p>${id}</p><use-layer id="${nodes[plain]?.children[0] ?? "gone"}"/></div>` } }]],
        [false, [insert(other, id, [id + "x"]), { op: "insert", parentId: box, node: { html: `<section><use-layer id="${id}"/><use-layer id="${id}"/><use-layer id="${group}"/></section>` } }]],
        [false, [{ op: "duplicate", nodeId: group, as: "copy" }, { op: "update", nodeId: "@copy", name: id }, { op: "duplicate", nodeId: group }]],
        [false, [{ op: "update_style", nodeId: copy, styles: { color } }, { op: "update_attrs", nodeId: copy, attrs: { title: id } }]],
        [false, [{ op: "reset_overrides", nodeId: copy }]],
        [false, [{ op: "reset_overrides", nodeId: changed }]],
        [true, [{ op: "arrange", nodeIds: [...new Set([first, second])], columns: 1 }, { op: "update", nodeId: words, attrs: { title: id } }]],
        [false, [insert(box, id), { op: "delete", nodeId: group }]],
        [false, [{ op: "move", nodeId: away, parentId: box }, { op: "move", nodeId: back, parentId: nodes[away]?.parentId ?? "gone" }]],
        [false, [insert("page-1", id, [id + "x"]), insert("page-1", id + "y", [id + "z"]), link(id + "x", id + "y"), link(id + "z", id)]],
        [false, [{ op: "create_component", nodeId: plain }, { op: "instantiate_component", nodeId: plain, parentId: box }]],
        [false, [{ op: "instantiate_component", nodeId: master, parentId: other }]],
        [false, [insert(master, id)]],
        [false, [insert(master, id), { op: "delete", nodeId: nodes[master]?.children[0] ?? "gone" }]],
        [false, [{ op: "delete", nodeId: nodes[master]?.children[0] ?? "gone" }]],
        [false, [{ op: "delete", nodeId: master }]],
        [false, [{ op: "delete", nodeId: first }]],
        [false, [{ op: "delete", nodeId: first }, ...(second === first ? [] : [{ op: "delete", nodeId: second } as const])]],
      ];
      const [usual, ops] = kinds[random(round < 3 ? kinds.length - 2 : kinds.length)]!;
      const page = pages[i]!;
      const now = page.editor.state.doc;
      const guard = random(4) === 0 ? Object.fromEntries(Object.values(now.frames).map((frame) => [frame.id, frame.rev])) : undefined;
      answered.delete(names[i]!);
      const start = values();
      const [only] = ops as readonly LoosePatchOp[];
      const answer = only!.op === "reset_overrides" ? await page.call("reset_instance_overrides", { nodeId: only!.nodeId, ...(guard ? { expectedRev: guard } : {}) }) : await page.patch(ops, guard);
      answered.add(names[i]!);
      // A component that gets and loses layers at once has to be split.
      return { who: names[i]!, ops, common: usual ? [box, other, away, child, words] : null, answer, start, writes: [] };
    };
    log = [];
    last = values();
    lastReplies.clear();
    rough = true;
    sluggish = random(5) === 0;
    forgetful = random(4) === 0;
    const alone = random(3) === 0;
    const working = alone ? [random(3)] : [0, 1, 2];
    fading = random(4) === 0 ? { page: working[random(working.length)]!, left: random(4) } : null;
    const gone = fading?.page;
    const calls = working.map(async (i) => {
      await new Promise((resolve) => setTimeout(resolve, random(200)));
      return call(i);
    });
    const colour = `#${(0x100000 + round * 4096 + (seed % 4096)).toString(16)}`;
    const painted = choose(({ sourceId, instanceOf }) => !sourceId && !instanceOf);
    let isPainted = false;
    if (!alone) setTimeout(() => {
      // Somebody can have deleted it on this screen already.
      if (!person.editor.state.doc.nodes[painted]) return;
      person.editor.edit([{ op: "update_attrs", nodeId: painted, attrs: { lang: colour } }], "Person");
      isPainted = true;
    }, random(300));
    const all = await finish(Promise.all(calls), 600_000);
    rough = false;
    sluggish = false;
    if (gone !== undefined) {
      fading = null;
      pages[gone]!.sync.stop();
    }
    await vi.advanceTimersByTimeAsync(30_000);
    const story = () => JSON.stringify(all.map(({ who, ops, answer }) => ({ who, ops, vanished: gone !== undefined && names[gone] === who, answer: answer?.ok ? answer.value.artboards : [answer?.code, answer?.message, answer?.details] })), null, 1);
    expect(late, `round ${round}: written after the answer\n${story()}`).toEqual([]);
    const states = await Promise.all([...log.map(({ before }) => before), values()].map(docOf));
    for (const item of all) {
      const mine = { ...item, writes: log.filter(({ by, key }) => by === item.who && key.startsWith("canvas/")) };
      const { answer, common, writes } = mine;
      const vanished = gone !== undefined && names[gone] === item.who;
      expect(["conflict", "not_saved", "unconfirmed", "partly_saved", "split_needed", "not_found", "invalid_target", "ambiguous", "invalid_op", "layer_locked", undefined], JSON.stringify(answer)).toContain(answer!.code);
      // What the same call has made is there, whatever it was called. Another agent cannot have taken it away.
      const own = /^n\d+[abc]/.exec(JSON.stringify(item.ops).match(/"(n\d+[abc])"/)?.[1] ?? "")?.[0];
      if (own && answer!.code === "not_found") expect(answer!.message, story()).not.toMatch(new RegExp(`(layer|find) "?${own}[xyz]?\\b(?!-)`));
      // Another agent can have made a component of one of them in the same round.
      const isCommon = common !== null && !states.some((state) => common.some((id) => inMaster(state, id)));
      if (isCommon) expect(answer!.code, `round ${round}: agents do this all the time\n${story()}`).not.toBe("split_needed");
      expect(await wrongWrites(mine, log), `round ${round}: ${item.who} has stored something else\n${story()}`).toEqual([]);
      if (answer!.ok) applied += 1;
      // What the instance has changed by itself is gone in the version that the answer speaks of.
      const [reset] = item.ops as readonly LoosePatchOp[];
      if (answer!.ok && reset!.op === "reset_overrides") for (const { key, value } of writes) {
        const list = key.startsWith(FRAME) ? nodesOf(value) : [];
        const inside = (layer: string): string[] => [layer, ...(list.find((node) => node.id === layer)?.children ?? []).flatMap(inside)];
        if (list.some((node) => node.id === reset!.nodeId && node.instanceOf)) expect(inside(reset!.nodeId!).filter((layer) => list.find((node) => node.id === layer)?.overrides?.length), `round ${round}: reset\n${story()}`).toEqual([]);
      }
      const said: Record<string, string> = { ...(answer!.ok ? answer!.value.artboards : answer!.details?.artboards) };
      if (answer!.ok) expect(Object.values(said).every((outcome) => outcome === "stored")).toBe(true);
      const written = new Set(writes.filter(({ key }) => key.startsWith(FRAME)).map(({ key }) => key.slice(FRAME.length)));
      for (const [id, outcome] of Object.entries(said)) {
        // Two agents can want the same. Whoever finds exactly that in the storage has nothing left to do.
        const same = outcome !== "stored" || written.has(id) ? [] : log.filter(({ by, key }) => by !== item.who && key === FRAME + id);
        for (const write of same) if ((await wrongWrites({ ...mine, writes: [write] }, log)).length === 0) written.add(id);
      }
      for (const [id, outcome] of Object.entries(said)) if (outcome !== "unknown") expect([id, written.has(id)], `round ${round}: ${item.who} says ${outcome}\n${story()}`).toEqual([id, outcome === "stored"]);
      // And why it is not stored, as far as the storage has said.
      for (const [id, outcome] of Object.entries(said)) {
        const isRefused = lastReplies.get(`${item.who} ${FRAME + id}`) === "quota_exceeded";
        if (!vanished && (outcome === "refused" || outcome === "not_tried" || outcome === "conflict")) expect([id, outcome, isRefused], `round ${round}: why\n${story()}`).toEqual([id, outcome, outcome === "refused"]);
      }
      // Nothing is stored that the answer does not name.
      for (const id of written) expect(Object.keys(said), `round ${round}: ${item.who} does not name everything\n${story()}`).toContain(id);
      if (!vanished && !answer!.ok && answer!.message!.includes("Nothing was applied")) expect(writes, `round ${round}: ${item.who}\n${story()}`).toEqual([]);
      if (!answer!.ok && !["unconfirmed", "partly_saved"].includes(answer!.code!)) expect(answer!.message).toContain("Nothing was applied");
    }
    if (alone) for (const { key, value, before } of log) {
      const now = new Map(before);
      if (value === null) now.delete(key);
      else now.set(key, value);
      const doc = await docOf(now);
      // What others have left behind in an earlier round does not count.
      const old = await docOf(before);
      // An instance keeps the link that it has from its component when the component goes.
      const inherited = Object.values(old.nodes).flatMap(({ id, linkToArtboardId }) => (linkToArtboardId && !old.frames[linkToArtboardId] ? [`${id} links to nothing`] : []));
      const known = [...danglingIn(old), ...inherited, ...deadLinksIn(before)];
      expect([...treeProblems(doc), ...danglingIn(doc).filter((problem) => !known.includes(problem))], `round ${round}: after the write of ${key}\n${story()}`).toEqual([]);
    }
    if (gone !== undefined) pages[gone] = await openPage(cells, names[gone]!, mortal(names[gone]!, gone));
    answered.clear();
    const after = (await openPage(cells, "after")).editor.state.doc;
    const look = ({ pages: list, frames: places, nodes: layers }: CanvasDoc) => JSON.stringify([list.map(({ id, frameIds }) => [id, frameIds]), Object.values(places).map((frame) => [frame.id, frame.x, frame.y, frame.width, frame.height]).sort(), Object.values(layers).map(lookOf).sort()]);
    for (const { editor } of [...pages, person]) {
      expect(treeProblems(editor.state.doc)).toEqual([]);
      expect(look(editor.state.doc), `round ${round}: a page shows something else\n${story()}`).toBe(look(after));
    }
    expect(pages.flatMap(({ editor }) => editor.state.conflicts), `round ${round}: copies\n${story()}`).toEqual([]);
    if (isPainted) colours.set(colour, painted);
    for (const key of copiesIn(cells)) if (!copies.has(key)) {
      copies.add(key);
      const layers = nodesOf(cells.cells.get(key)!.value).filter(({ id, attrs }) => colours.get(attrs.lang ?? "") === id);
      // The person's new colour did not fit on what someone else has stored. An instance of the component shows it too.
      const isNew = after.nodes[painted]?.attrs.lang !== colour && nodesOf(cells.cells.get(key)!.value).some(({ id, sourceId, attrs }) => attrs.lang === colour && (id === painted || sourceId === painted));
      // Or the layer was stored in two artboards, and the version with an older colour went first. At that moment nobody can know whether
      // the layer will be deleted in the other one as well. An agent may delete what the person has stored before, without a copy.
      const states = [...log.map(({ before }) => before), values()];
      let isHalf = false;
      for (const { id, attrs } of layers) {
        if (!states.some((state) => [...state].filter(([other, text]) => other.startsWith(FRAME) && nodesOf(text).some((node) => node.id === id)).length > 1)) continue;
        for (const state of states) isHalf ||= (await docOf(state)).nodes[id]?.attrs.lang !== attrs.lang;
      }
      if (!isNew && !isHalf) needless += 1;
      // In rare cases a window cannot tell that a copy is not needed: if it hears of two artboards in the wrong order, or if it sets a
      // whole artboard aside. One too many is better than one too few, but they must not pile up.
      expect(needless, `round ${round}: copies that nobody needs\n${story()}`).toBeLessThanOrEqual(1);
    }
    // It is in the document or in a copy. Or it was stored, and an agent that could see it has deleted it.
    const isKept = after.nodes[painted]?.attrs.lang === colour || copiesIn(cells).some((key) => nodesOf(cells.cells.get(key)!.value).some(({ id, attrs }) => id === painted && attrs.lang === colour));
    const wasStored = log.some(({ by, key, value }) => by === "person" && key.startsWith(FRAME) && value?.includes(colour));
    if (isPainted) expect(isKept || (wasStored && !after.nodes[painted]), `round ${round}: the person's colour is gone\n${story()}`).toBe(true);
    // The answer names the revision that the same page takes next, unless someone else has changed the artboard since.
    for (const [n, { answer, who }] of all.entries()) for (const [id, rev] of Object.entries((answer?.ok ? answer.value.rev : {}) as Record<string, number>)) {
      const ofKey = log.filter(({ key }) => key === FRAME + id);
      if (ofKey.at(-1)?.by === who && log.every(({ by }) => by === who)) expect(pages[working[n]!]!.editor.state.doc.frames[id]?.rev, `revision of ${id} after ${story()}`).toBe(rev);
    }
  }
  expect(applied).toBeGreaterThan(0);
  expect(cells.cells.get(INDEX)!.value).not.toBeNull();
});
