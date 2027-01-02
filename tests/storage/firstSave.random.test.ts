import { expect, it } from "vitest";
import { createDemoDoc } from "../../src/core/seed.ts";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { Editor } from "../../src/state/editor.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";

const SEEDS = Number(process.env.FIRST_SEEDS ?? 200);
const FIRST = Number(process.env.FIRST_FIRST ?? 1);
const SAMPLE = ["demo-hero", "demo-pricing", "demo-mobile"];

/** The same numbers again for the same seed. */
function generator(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("the sample design is whole but for what was deleted, and keeps every edit, whenever a window vanishes (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const cells = new MemoryCells();
  const log: string[] = [];
  /** So many changes of the page list do not fit into the storage any more. Deleting makes room. */
  let refused = 0;
  const openWindow = async (name: string, lives: number) => {
    let left = lives;
    const inner = memoryStorage(cells, name);
    const alive = async <T,>(work: () => Promise<T>): Promise<T> => (left > 0 ? work() : new Promise<T>(() => {}));
    const editor = new Editor();
    /** What was stored when it loaded. Without an artboard that it shows, it is at the first save, or at finishing one. */
    let found: string[] = [];
    const sync = new DocSync({ ...inner, keys: async (prefix) => (prefix === "canvas/" ? (found = await inner.keys(prefix)) : inner.keys(prefix)), set: (key, value, options) => alive(async () => {
      if (key === "canvas/index" && refused > 0 && options?.expectedRev) {
        refused -= 1;
        throw new Error("quota_exceeded");
      }
      return inner.set(key, value, options);
    }).finally(() => void (left -= 1)), delete: (key, options) => alive(() => inner.delete(key, options)).finally(() => void (left -= 1)) }, {
      getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed), onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
    });
    const { doc, empty } = await sync.load(createDemoDoc);
    editor.load(empty ? createDemoDoc() : doc);
    const isFirst = SAMPLE.some((id) => editor.state.doc.frames[id] && !found.includes(`canvas/frame/${id}`));
    editor.onDocChange = (source) => void (source !== "remote" && sync.noteChange());
    sync.start();
    return { name, editor, sync, isFirst, isAlive: () => left > 0 };
  };
  const rest = async () => void (await new Promise((resolve) => setTimeout(resolve, 0)));
  /** Deleted by someone, and deleted by a window that could store it. */
  const [tried, done] = [new Set<string>(), new Set<string>()];
  /** The name that somebody gave an artboard last, if nobody else was at it in the same round. */
  const names = new Map<string, string>();
  let serial = 0;
  for (let round = 0; round < 3; round += 1) {
    const isLast = round === 2;
    const windows = [];
    for (let i = 0; i <= random(2); i += 1) windows.push(await openWindow(`w${round}${i}`, isLast || random(3) === 0 ? Infinity : random(7)));
    const touched: { readonly window: (typeof windows)[number]; readonly id: string; readonly name: string | null }[] = [];
    for (let step = 0; step < 4; step += 1) {
      const window = windows[random(windows.length)]!;
      const { editor } = window;
      const choice = random(8);
      const there = SAMPLE.filter((id) => editor.state.doc.frames[id]);
      if (choice === 0 && there.length > 0) {
        const id = there[random(there.length)]!;
        log.push(`${window.name} deletes ${id}`);
        editor.edit([{ op: "delete", nodeId: id }], "Delete");
        tried.add(id);
        touched.push({ window, id, name: null });
        names.delete(id);
      } else if (choice === 6 && there.length > 0) {
        const [id, name] = [there[random(there.length)]!, `Name ${(serial += 1)}.`];
        log.push(`${window.name} calls ${id} ${name}`);
        editor.edit([{ op: "rename", nodeId: id, name }], "Rename");
        touched.push({ window, id, name });
        names.delete(id);
      } else if (choice === 7) {
        log.push("the storage is full");
        refused = 1 + random(4);
      } else if (choice === 1) {
        log.push(`${window.name} inserts`);
        editor.edit([{ op: "insert", parentId: editor.state.pageId, node: { id: `own${(serial += 1)}`, tag: "div" } }], "Insert");
      } else if (choice === 2) {
        log.push(`${window.name} renames the page`);
        editor.renamePage(editor.state.pageId, `Page ${(serial += 1)}`);
      } else {
        log.push(`${window.name} saves`);
        void window.sync.flush();
      }
      if (random(2) === 0) await rest();
    }
    for (let i = 0; i < 4; i += 1) {
      for (const { sync } of windows) void sync.flush();
      await rest();
    }
    log.push(`alive: ${windows.filter((window) => window.isAlive()).map(({ name }) => name).join()}, stored: ${[...cells.cells].filter(([, { value }]) => value !== null).map(([key]) => key.slice(7)).join()}`);
    for (const { window, id, name } of touched) {
      const last = touched.filter((item) => item.id === id && item.window === window).at(-1)!;
      // An edit in another window can win over a deletion, and its name over this one.
      if (!window.isAlive() || window.editor.state.status.state !== "saved" || last.name !== name || touched.some((item) => item.id === id && item.window !== window && (name ?? item.name) !== null)) continue;
      if (name !== null) names.set(id, name);
      // Another window can still be at the first save. It stores the artboard although this one has deleted it, as on main.
      else if (!windows.some((other) => other !== window && other.isFirst)) done.add(id);
    }
    for (const { sync } of windows) sync.stop();
  }
  const { editor } = await openWindow("reader", Infinity);
  const shown = SAMPLE.filter((id) => editor.state.doc.frames[id]);
  expect(SAMPLE.filter((id) => !tried.has(id) && !shown.includes(id)), `missing\n${log.join("\n")}`).toEqual([]);
  expect(shown.filter((id) => done.has(id)), `back again\n${log.join("\n")}`).toEqual([]);
  // Another window that began on the empty storage can be first with the artboard. Then the edit is in a copy, as on main.
  const copies = [...cells.cells].filter(([key]) => key.startsWith("conflict/")).map(([, { value }]) => value ?? "");
  const lost = [...names].filter(([id, name]) => editor.state.doc.nodes[id]?.name !== name && !copies.some((copy) => copy.includes(name)));
  expect(lost, `lost\n${log.join("\n")}`).toEqual([]);
});

/** What everybody finds in the end, and what each window has written on the way. The first save comes as far as `count` writes. */
async function play(seed: number, count: number) {
  const random = generator(seed * 7919);
  const cells = new MemoryCells();
  const rest = async () => void (await new Promise((resolve) => setTimeout(resolve, 0)));
  const log: string[] = [];
  const openWindow = async (name: string, lives = Infinity) => {
    let left = lives;
    const inner = memoryStorage(cells, name);
    const editor = new Editor();
    const written: string[] = [];
    const sync = new DocSync({ ...inner, set: (key, value, options) => (left-- > 0 ? (written.push(key), inner.set(key, value, options)) : new Promise(() => {})) }, { getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed), onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice) });
    const { doc, empty } = await sync.load(createDemoDoc);
    editor.load(empty ? createDemoDoc() : doc);
    editor.onDocChange = (source) => void (source !== "remote" && sync.noteChange());
    sync.start();
    // It finishes the first save, if that is still to be done.
    void sync.flush();
    await rest();
    written.length = 0;
    return { name, editor, sync, written };
  };
  (await openWindow("first", count)).sync.stop();
  const writes: string[] = [];
  let serial = 0;
  for (let round = 0; round < 3; round += 1) {
    const windows = [];
    for (let i = 0; i <= random(2); i += 1) windows.push(await openWindow(`w${round}${i}`));
    const gone = new Set<string>();
    for (let step = 0; step < 5; step += 1) {
      const { name, editor, sync } = windows[random(windows.length)]!;
      if (gone.has(name)) continue;
      const { doc, pageId } = editor.state;
      const [choice, one, other] = [random(9), random(3), random(3)];
      const [id, to] = [SAMPLE[one]!, SAMPLE[other]!];
      const inside = doc.nodes[id]?.children.at(-1);
      const edit = (what: string, op: LayerPatchOp) => {
        log.push(`${name} ${what}`);
        editor.edit([op], "Edit");
      };
      serial += 1;
      if (choice === 0 && doc.frames[id]) edit(`deletes ${id}`, { op: "delete", nodeId: id });
      else if (choice === 1) edit("inserts an artboard", { op: "insert", parentId: pageId, node: { id: `own${serial}`, tag: "div" } });
      else if (choice === 2) {
        log.push(`${name} renames the page`);
        editor.renamePage(pageId, `Page ${serial}`);
      } else if (choice === 3 && doc.frames[id]) edit(`renames ${id}`, { op: "rename", nodeId: id, name: `Name ${serial}` });
      else if (choice === 4 && inside && doc.frames[to] && id !== to) edit(`moves ${inside} from ${id} to ${to}`, { op: "move", nodeId: inside, parentId: to });
      else if (choice === 5 && inside) edit(`deletes ${inside} in ${id}`, { op: "delete", nodeId: inside });
      else if (choice === 6) {
        log.push(`${name} undoes`);
        editor.undo();
      } else if (choice === 7) {
        log.push(`${name} vanishes`);
        gone.add(name);
        sync.stop();
      } else {
        log.push(`${name} saves`);
        void sync.flush();
      }
      if (random(2) === 0) await rest();
    }
    for (let i = 0; i < 4; i += 1) {
      for (const { name, sync } of windows) if (!gone.has(name)) void sync.flush();
      await rest();
    }
    for (const { name, sync, written } of windows) {
      sync.stop();
      writes.push(`${name}: ${written.map((key) => key.replace(/\d{10,}/, "time")).sort().join(", ")}`);
    }
  }
  const { doc } = (await openWindow("reader")).editor.state;
  const layers = Object.fromEntries(Object.values(doc.nodes).map(({ id, name, parentId, children }) => [id, [name, parentId, children]]));
  return { log, end: { pages: doc.pages.map(({ id, name, frameIds }) => [id, name, frameIds]), layers, writes } };
}

it.each(Array.from({ length: Math.ceil(SEEDS / 4) }, (_, i) => FIRST + i))("a first save that another window finished is like one that did not stop (seed %i)", async (seed) => {
  const { end, log } = await play(seed, Infinity);
  for (const count of [1, 2, 3, 4]) expect((await play(seed, count)).end, `${count} writes\n${log.join("\n")}`).toEqual(end);
});
