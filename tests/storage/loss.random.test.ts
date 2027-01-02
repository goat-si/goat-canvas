import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renamePage } from "../../src/core/pages.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { lookOf } from "../../src/storage/conflicts.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync, type SaveStatus } from "../../src/storage/sync.ts";
import { busyDoc, type Fact, factsOf, notePlaces, readBy, stillOpen, type View, viewOfCopy } from "../facts.ts";
import { treeProblems } from "../helpers.ts";
import { generator, unreliable } from "./unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Client {
  doc: CanvasDoc;
  sync: DocSync;
  status: SaveStatus;
}

const SEEDS = Number(process.env.LOSS_SEEDS ?? 60);
const FIRST = Number(process.env.LOSS_FIRST ?? 1);

/**
 * Three people edit few layers in every way, often two of them at the very same moment, on a storage that answers late and now and
 * then loses an answer. Whatever a person has done must be in the document at the end or in a conflict copy, unless someone who
 * saw it has changed it since.
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("nothing a person does is lost without a word (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  let calm = false;
  let writes = 0;
  let facts: Fact[] = [];
  const places = new Map<string, Set<string>>();
  /** New places in a list that were stored. Whoever takes the layer to another artboard after that has gone further, also without knowing. */
  const storedPlaces = new Set<Fact>();
  cells.listeners.add(({ key }) => {
    writes += 1;
    const value = cells.cells.get(key)?.value;
    if (!value || !key.startsWith("canvas/frame/")) return;
    notePlaces(places, value);
    for (const fact of facts) if (fact.place && fact.holds(viewOfCopy(value))) storedPlaces.add(fact);
  });
  const open = async (name: string): Promise<Client> => {
    const client: Client = { doc: busyDoc(), sync: null as unknown as DocSync, status: { state: "saved" } };
    client.sync = new DocSync(unreliable(memoryStorage(cells, name), random, () => calm), {
      getDoc: () => client.doc, onStatus: (status) => void (client.status = status), onConflict: () => {},
      adopt(doc, _changed, replaced = []) {
        client.doc = doc;
        // Undo in one window is no place for what another person has done.
        expect(replaced).toEqual([]);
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
  const deleted = new Set<string>();
  const doneBy = new Map<string, Client[]>();
  const log: string[] = [];
  const edit = (client: Client, i: number) => {
    const { nodes, frames } = client.doc;
    const ids = Object.keys(nodes);
    const pick = (fits: (id: string) => boolean = () => true) => {
      const found = ids.filter(fits);
      return found[random(Math.max(1, found.length))] ?? "gone";
    };
    const sibling = pick((id) => (nodes[nodes[id]!.parentId ?? ""]?.children.length ?? 0) > 1);
    const list = nodes[nodes[sibling]?.parentId ?? ""];
    const kinds: (() => LayerPatchOp)[] = [
      () => ({ op: "update_text", nodeId: pick((id) => nodes[id]!.text !== undefined), text: `typed-${i}` }),
      () => ({ op: "update_text", nodeId: pick((id) => Boolean(nodes[id]!.sourceId) && nodes[id]!.text !== undefined), text: `own-${i}` }),
      () => ({ op: "update_style", nodeId: pick(), styles: { color: `#${100_000 + i}` } }),
      () => ({ op: "update_attrs", nodeId: pick(), attrs: { title: `title-${i}` } }),
      () => ({ op: "move", nodeId: sibling, parentId: list?.id ?? "gone", index: random(list?.children.length ?? 1) }),
      () => ({ op: "move", nodeId: sibling, parentId: list?.id ?? "gone", index: random(list?.children.length ?? 1) }),
      () => ({ op: "move", nodeId: pick((id) => !frames[id]), parentId: pick((id) => nodes[id]!.text === undefined), index: random(3) }),
      () => ({ op: "delete", nodeId: pick((id) => !frames[id] && nodes[id]!.children.length > 0) }),
      () => ({ op: "delete", nodeId: pick((id) => !frames[id]) }),
      () => ({ op: "insert", parentId: pick((id) => nodes[id]!.text === undefined), index: random(3), node: { id: `n${i}`, tag: "p", ...(random(2) === 0 ? { text: `new-${i}` } : {}) } }),
      () => ({ op: "rename", nodeId: pick(), name: `Name ${i}` }),
      () => ({ op: "toggle", nodeId: pick(), hidden: random(2) === 0 }),
      () => ({ op: "update_style", nodeId: pick((id) => Boolean(frames[id])), styles: { [random(2) === 0 ? "width" : "left"]: `${400 + i}px` } }),
      () => ({ op: "detach_instance", nodeId: pick((id) => Boolean(nodes[id]!.instanceOf)) }),
      () => ({ op: "duplicate", nodeId: pick((id) => !frames[id]) }),
      () => ({ op: "set_link", nodeId: pick((id) => !frames[id]), linkToArtboardId: random(3) === 0 ? null : pick((id) => Boolean(frames[id])) }),
      () => ({ op: "create_component", nodeId: pick((id) => !frames[id] && nodes[id]!.children.length > 0) }),
      () => ({ op: "instantiate_component", nodeId: pick((id) => Boolean(nodes[id]!.component) && !frames[id]), parentId: pick((id) => nodes[id]!.text === undefined) }),
    ];
    const before = client.doc;
    let op: LayerPatchOp | string = kinds[random(kinds.length)]!();
    let after: CanvasDoc;
    // Only one of them sorts the artboards. If two do that at the same moment, the page list knows one order only.
    if (client === people[0] && random(12) === 0) op = { op: "move", nodeId: pick((id) => Boolean(frames[id])), parentId: "page-1", index: random(3) };
    try {
      if (client === people[1] && random(12) === 0) {
        op = "rename page";
        after = renamePage(before, "page-1", `Page ${i}`);
      } else ({ doc: after } = applyLayerPatches(before, [op as LayerPatchOp]));
    } catch {
      return;
    }
    if (after === before) return;
    log.push(`${people.indexOf(client)}: ${JSON.stringify(op)}`);
    for (const id in before.nodes) if (!after.nodes[id]) deleted.add(id);
    // Someone else can have done and stored the very same just before, and this window has not heard of it. Then it is theirs, and
    // whoever has seen that may change it.
    const stored = [...cells.cells].flatMap(([key, { value }]) => (key.startsWith("canvas/frame/") && value !== null ? [viewOfCopy(value)] : []));
    const made = factsOf(before, after, typeof op === "string" || op.op !== "move" ? undefined : op.nodeId);
    const read = readBy(client.sync);
    const isThere = (views: readonly View[], fact: Fact) => views.some((view) => view.nodes[fact.id] && fact.holds(view));
    // What leads back to the version that this window has read leaves nothing to save.
    const own = made.filter((fact) => !isThere(read, fact) && !(doneBy.get(fact.name)?.some((who) => who !== client) && isThere(stored, fact)));
    for (const { name } of made) doneBy.set(name, [...(doneBy.get(name) ?? []), client]);
    facts = [...stillOpen(facts, before, after, read), ...own];
    client.doc = after;
    client.sync.noteChange();
  };
  for (let i = 0; i < 50; i += 1) {
    const client = people[random(3)]!;
    edit(client, i * 2);
    if (random(3) === 0) {
      const other = people[(people.indexOf(client) + 1 + random(2)) % 3]!;
      edit(other, i * 2 + 1);
      // Both save at the same moment.
      void client.sync.flush();
      void other.sync.flush();
    }
    await vi.advanceTimersByTimeAsync(random(random(4) === 0 ? 3000 : 400));
  }
  calm = true;
  await vi.advanceTimersByTimeAsync(120_000);
  const settled = writes;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(writes - settled, "writes although nobody edits").toBe(0);

  const fresh = await open("fresh");
  const all: View[] = [fresh.doc, ...[...cells.cells].flatMap(([key, { value }]) => (key.startsWith("conflict/") && value !== null ? [viewOfCopy(value, places)] : []))];
  // If one person deletes a layer while another takes its group to another artboard, the layer comes back and stands at the end.
  const cameBack = (fact: Fact) => fact.pair?.some((id) => deleted.has(id)) ?? false;
  expect(facts.filter((fact) => !cameBack(fact) && !storedPlaces.has(fact) && !all.some((view) => fact.holds(view))).map(({ name }) => name), `lost without a word after\n${log.join("\n")}`).toEqual([]);
  const plain = ({ doc }: Client) => ({
    pages: doc.pages, frames: Object.fromEntries(Object.values(doc.frames).sort((a, b) => (a.id < b.id ? -1 : 1)).map((frame) => [frame.id, { ...frame, rev: 0 }])),
    nodes: Object.fromEntries(Object.entries(doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1))),
  });
  for (const client of [...people, fresh]) {
    expect(treeProblems(client.doc)).toEqual([]);
    expect(client.status).toEqual({ state: "saved" });
    expect(plain(client)).toEqual(plain(fresh));
  }
  const copies = [...cells.cells].flatMap(([key, { value }]) => (key.startsWith("conflict/") && value !== null ? [key.slice(0, key.lastIndexOf("/")) + lookOf(value, true)] : []));
  expect(new Set(copies).size, "equal copies").toBe(copies.length);
});

