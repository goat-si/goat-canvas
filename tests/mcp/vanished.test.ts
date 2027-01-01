import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { TURN_KEY } from "../../src/storage/turn.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { treeProblems } from "../helpers.ts";
import { copiesIn, finish, layersIn, openPage, slow, stored } from "../page.ts";

const FRAME = "canvas/frame/";
const INDEX = "canvas/index";
const box = (id: string, parentId = "hero") => ({ op: "insert", parentId, node: { id, tag: "div" } });
const text = (nodeId: string, value: string) => ({ op: "update_text" as const, nodeId, text: value });
const move = (nodeId: string, parentId: string) => ({ op: "move" as const, nodeId, parentId });
const del = (nodeId: string) => ({ op: "delete" as const, nodeId });
const held = (cells: MemoryCells) => [...cells.cells].filter(([key, { value }]) => key.startsWith("lock/") && value !== null).map(([key]) => key);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * A window whose connection ends after some writes to the document: nothing that it sends arrives any more, and no answer comes.
 * With `wake` everything it had sent goes on from there, as if the machine had slept.
 */
function fading(writes: number) {
  let left = writes;
  let wake = () => {};
  const awake = new Promise<void>((resolve) => (wake = resolve));
  let asleep = false;
  const pass = async () => {
    if (asleep) await awake;
  };
  const write = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    if (key.startsWith("canvas/") && left <= 0) asleep = true;
    await pass();
    if (key.startsWith("canvas/")) left -= 1;
    return work();
  };
  return {
    isAsleep: () => asleep,
    wake: () => {
      left = Number.POSITIVE_INFINITY;
      asleep = false;
      wake();
    },
    change: (storage: CanvasStorage): CanvasStorage => ({
      ...storage,
      getWithRev: (key) => pass().then(() => storage.getWithRev(key)),
      keys: (prefix) => pass().then(() => storage.keys(prefix)),
      set: (key, value, options) => write(key, () => storage.set(key, value, options)),
      delete: (key, options) => write(key, () => storage.delete(key, options)),
    }),
  };
}

/** What the document shows, without revisions and notes of edits. */
const plain = (cells: MemoryCells) => openPage(cells, "fresh").then(({ editor: { state: { doc } } }) => ({
  pages: doc.pages, frames: Object.keys(doc.frames).sort(),
  layers: Object.values(doc.nodes).map(({ id, parentId, children, text: words, styles, attrs }) => [id, parentId, children, words, styles, attrs]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
}));

const CHANGES: readonly (readonly [string, readonly unknown[], number])[] = [
  ["new layers in two artboards", [box("x"), box("y", "side")], 2],
  ["a move to another artboard", [move("row", "side")], 2],
  ["a new artboard", [{ op: "insert", parentId: "page-1", index: 0, node: { id: "new", tag: "div", children: [{ id: "in", tag: "p", text: "New" }] } }], 2],
  ["a deleted artboard", [del("hero")], 2],
  ["two deleted artboards", [del("hero"), del("side")], 3],
  ["an edit and a deletion", [text("a", "Agent"), box("x", "side"), del("title")], 2],
];

describe("a window that vanishes in the middle of a change of several records", () => {
  it.each(CHANGES.flatMap(([name, ops, count]) => Array.from({ length: count + 1 }, (_, writes) => [name, writes, ops] as const)))("leaves all or nothing of it: %s, after %i writes", async (_name, writes, ops) => {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    await finish(b.sync.flush());
    const before = await plain(cells);
    const link = fading(Number.POSITIVE_INFINITY);
    let gone: ReturnType<typeof fading> | null = null;
    const a = await openPage(cells, "a", (storage) => ({
      ...storage,
      getWithRev: (key) => (gone ? gone.change(storage) : link.change(storage)).getWithRev(key),
      keys: (prefix) => (gone ? gone.change(storage) : link.change(storage)).keys(prefix),
      set: (key, value, options) => (gone ? gone.change(storage) : link.change(storage)).set(key, value, options),
      delete: (key, options) => (gone ? gone.change(storage) : link.change(storage)).delete(key, options),
    }));
    gone = fading(writes);
    void a.patch(ops);
    await vi.advanceTimersByTimeAsync(200);
    a.sync.stop();
    // Nobody has an agent here. The open window of a person is enough.
    await vi.advanceTimersByTimeAsync(12_000);
    const after = await plain(cells);
    const whole = new MemoryCells();
    const c = await openPage(whole, "c");
    await finish(c.patch(ops));
    const all = await plain(whole);
    expect(writes === 0 ? [before] : [before, all]).toContainEqual(after);
    expect(held(cells)).toEqual([]);
    expect(treeProblems(b.editor.state.doc)).toEqual([]);
    expect(b.editor.state.status).toEqual({ state: "saved" });
    expect(copiesIn(cells)).toEqual([]);
  });

  it.each([1, 2])("leaves nothing of a plan that is too long for one record, after %i writes", async (writes) => {
    const cells = new MemoryCells();
    const small = (storage: CanvasStorage): CanvasStorage => ({
      ...storage, maxValueBytes: 6000,
      set: (key, value, options) => (new TextEncoder().encode(value).length > 6000 ? Promise.reject(new Error("value_too_large")) : storage.set(key, value, options)),
    });
    const b = await openPage(cells, "b", small);
    await finish(b.sync.flush());
    const before = await plain(cells);
    let fade = fading(Number.POSITIVE_INFINITY);
    const a = await openPage(cells, "a", (storage) => ({ ...small(storage), set: (key, value, options) => fade.change(small(storage)).set(key, value, options), delete: (key, options) => fade.change(storage).delete(key, options) }));
    fade = fading(writes);
    const long = (id: string, parentId: string) => ({ op: "insert", parentId, node: { id, tag: "p", text: "한글과 😀 ".repeat(90) } });
    void a.patch([long("x", "hero"), long("y", "side"), { op: "insert", parentId: "page-1", node: { id: "new", tag: "div" } }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(held(cells).length).toBeGreaterThan(2);
    a.sync.stop();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await plain(cells)).toEqual(before);
    expect(held(cells)).toEqual([]);
  });

  it("does not leave a layer behind that comes back later", async () => {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    let fade = fading(Number.POSITIVE_INFINITY);
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => fade.change(storage).set(key, value, options) }));
    fade = fading(1);
    void a.patch([move("row", "side")]);
    await vi.advanceTimersByTimeAsync(200);
    a.sync.stop();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(b.editor.state.doc.nodes.row!.parentId).toBe("side");
    expect(await finish(b.patch([del("side")]))).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(3000);
    for (const { editor: { state: { doc } } } of [b, await openPage(cells, "fresh")]) expect([doc.frames.side, doc.nodes.row, doc.nodes.title?.parentId]).toEqual([undefined, undefined, "hero"]);
  });

  it("is repaired before the next agent builds on it, also if that was opened later", async () => {
    const cells = new MemoryCells();
    await openPage(cells, "first").then((page) => finish(page.sync.flush()).then(() => page.sync.stop()));
    const link = fading(Number.POSITIVE_INFINITY);
    let fade = link;
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => fade.change(storage).set(key, value, options), delete: (key, options) => fade.change(storage).delete(key, options) }));
    fade = fading(1);
    void a.patch([text("title", "Half"), text("side", "Half")]);
    await vi.advanceTimersByTimeAsync(200);
    a.sync.stop();
    expect(layersIn(cells).get("title").text).toBe("Half");
    const b = await openPage(cells, "b");
    const start = Date.now();
    // For this agent it looks as if there were nothing to do. But what it has read is taken back, and it hears of that.
    expect(await finish(b.patch([text("title", "Half")]))).toMatchObject({ ok: false, code: "conflict" });
    expect(Date.now() - start).toBeLessThan(9000);
    expect([layersIn(cells).get("title").text, layersIn(cells, "side").get("side").text]).toEqual(["Hello", undefined]);
    expect(await finish(b.patch([text("title", "Half")]))).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(held(cells)).toEqual([]);
  });

  it.each([1, 2])("cannot go on when it wakes up after another agent has taken over (%i writes before)", async (writes) => {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    let fade = fading(Number.POSITIVE_INFINITY);
    const a = await openPage(cells, "a", (storage) => ({
      ...storage,
      getWithRev: (key) => fade.change(storage).getWithRev(key), keys: (prefix) => fade.change(storage).keys(prefix),
      set: (key, value, options) => fade.change(storage).set(key, value, options), delete: (key, options) => fade.change(storage).delete(key, options),
    }));
    await finish(a.patch([{ op: "insert", parentId: "page-1", node: { id: "third", tag: "div" } }]));
    await vi.advanceTimersByTimeAsync(1000);
    fade = fading(writes);
    const late = a.patch([box("a1"), box("a2", "side"), box("a3", "third")]);
    await vi.advanceTimersByTimeAsync(200);
    expect(fade.isAsleep()).toBe(true);
    const seen: string[] = [];
    const answer = await finish(b.patch([box("b1"), box("b2", "side"), box("b3", "third")]));
    expect(answer).toMatchObject({ ok: true });
    // B holds the turn for another change now, and A wakes up.
    await memoryStorage(cells, "c").set(TURN_KEY, "someone else", { expectedRev: 0 });
    cells.listeners.add(({ key, source }) => void (source === "a" && key.startsWith("canvas/") && seen.push(key)));
    fade.wake();
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen, "writes of the window that has lost its turn").toEqual([]);
    for (const id of ["hero", "side", "third"]) expect([...layersIn(cells, id).keys()].filter((layer) => /^a\d$/.test(layer)), id).toEqual([]);
    await memoryStorage(cells, "c").delete(TURN_KEY);
    await finish(late);
    await vi.advanceTimersByTimeAsync(20_000);
    const count = ["hero", "side", "third"].map((id) => [...layersIn(cells, id).keys()].filter((layer) => /^a\d$/.test(layer)).length);
    expect([[0, 0, 0], [1, 1, 1]]).toContainEqual(count);
  });

  it("does not take what a person has done in between with it", async () => {
    const cells = new MemoryCells();
    const person = await openPage(cells, "person");
    let fade = fading(Number.POSITIVE_INFINITY);
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => fade.change(storage).set(key, value, options), delete: (key, options) => fade.change(storage).delete(key, options) }));
    fade = fading(1);
    void a.patch([text("title", "Agent"), text("a", "Agent"), box("new"), box("empty"), { op: "insert", parentId: "side", node: { id: "y", tag: "div" } }]);
    await vi.advanceTimersByTimeAsync(300);
    a.sync.stop();
    expect(person.editor.state.doc.nodes.title!.text).toBe("Agent");
    // The same artboard, the same layer, and a layer inside something that only the agent has made.
    person.editor.edit([text("title", "Mine"), { op: "update_style", nodeId: "a", styles: { color: "#ff0000" } }, { op: "insert", parentId: "new", node: { id: "mine", tag: "p", text: "Mine too" } }], "Person");
    await vi.advanceTimersByTimeAsync(15_000);
    for (const { nodes } of [person.editor.state.doc, (await openPage(cells, "fresh")).editor.state.doc]) {
      expect(nodes.title!.text).toBe("Mine");
      expect(nodes.a).toMatchObject({ text: "First", styles: { color: "#ff0000" } });
      expect(nodes.mine).toMatchObject({ parentId: "new", text: "Mine too" });
      expect([nodes.empty, nodes.y]).toEqual([undefined, undefined]);
    }
    expect([held(cells), person.editor.state.status, copiesIn(cells)]).toEqual([[], { state: "saved" }, []]);
    person.editor.undo();
    await finish(person.sync.flush());
    expect(layersIn(cells).has("mine")).toBe(false);
  });
});

describe("a repair that meets a person", () => {
  /** Agent A vanishes after `writes` writes. Then the person in another window does `byHand`, and the turn is taken over. */
  async function vanish(ops: readonly unknown[], writes: number, byHand: (person: Awaited<ReturnType<typeof openPage>>) => void | Promise<void>) {
    const cells = new MemoryCells();
    const person = await openPage(cells, "person");
    let fade = fading(Number.POSITIVE_INFINITY);
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => fade.change(storage).set(key, value, options), delete: (key, options) => fade.change(storage).delete(key, options) }));
    fade = fading(writes);
    void a.patch(ops);
    await vi.advanceTimersByTimeAsync(300);
    a.sync.stop();
    expect(held(cells)).toHaveLength(1);
    await byHand(person);
    await vi.advanceTimersByTimeAsync(15_000);
    const fresh = await openPage(cells, "fresh");
    expect([held(cells), person.editor.state.status]).toEqual([[], { state: "saved" }]);
    expect(fresh.editor.state.doc.nodes).toEqual(person.editor.state.doc.nodes);
    return { cells, person, doc: fresh.editor.state.doc };
  }

  it("does not bring back what the person has deleted, although the agent had planned that too", async () => {
    const { doc } = await vanish([text("side", "Agent"), del("title")], 0, async (person) => void (await person.byHand([del("title")])));
    expect([doc.nodes.title, doc.nodes.side!.text]).toEqual([undefined, undefined]);
    const { doc: other } = await vanish([del("side"), del("hero")], 0, async (person) => void (await person.byHand([del("side")])));
    expect([other.frames.side, other.nodes.title?.text]).toEqual([undefined, "Hello"]);
    const { doc: third } = await vanish([text("side", "Agent"), text("title", "Same")], 0, async (person) => void (await person.byHand([text("title", "Same")])));
    expect([third.nodes.title!.text, third.nodes.side!.text]).toEqual(["Same", undefined]);
  });

  it("does not turn an order that the person has just set into a copy", async () => {
    const { cells, doc } = await vanish([text("title", "Agent"), text("side", "Agent")], 0, async (person) => {
      await vi.advanceTimersByTimeAsync(4500);
      // The records get a new revision at the moment in which the person saves.
      for (let i = 0; i < 8; i += 1) {
        person.editor.edit([{ op: "move", nodeId: "b", parentId: "row", index: i % 2 }], "Person");
        await vi.advanceTimersByTimeAsync(90);
      }
    });
    expect([copiesIn(cells), doc.nodes.row!.children, doc.nodes.title!.text]).toEqual([[], ["a", "b"], "Hello"]);
  });
});

describe("a window that wakes up late", () => {
  it.each<[string, readonly unknown[], number]>([
    ["an edit of an artboard that the repair does not touch", [text("title", "Agent"), text("side", "Agent")], 1],
    ["the deletion of such an artboard", [text("title", "Agent"), del("side")], 1],
    ["a deletion that comes last", [move("row", "side"), move("title", "side"), del("hero")], 1],
    ["a new artboard", [box("a1"), { op: "insert", parentId: "page-1", node: { id: "new", tag: "div" } }], 1],
    ["the page list", [{ op: "insert", parentId: "page-1", index: 0, node: { id: "new", tag: "div" } }], 1],
  ])("does not get its last write through: %s", async (_name, ops, writes) => {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    await finish(b.sync.flush());
    let fade = fading(Number.POSITIVE_INFINITY);
    const a = await openPage(cells, "a", (storage) => ({
      ...storage, getWithRev: (key) => fade.change(storage).getWithRev(key), keys: (prefix) => fade.change(storage).keys(prefix),
      set: (key, value, options) => fade.change(storage).set(key, value, options), delete: (key, options) => fade.change(storage).delete(key, options),
    }));
    fade = fading(writes);
    const late = a.patch(ops);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(held(cells)).toEqual([]);
    const repaired = await plain(cells);
    await memoryStorage(cells, "c").set(TURN_KEY, "someone else", { expectedRev: 0 });
    fade.wake();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await plain(cells)).toEqual(repaired);
    await finish(late);
  });
});

describe("the 5 seconds of a turn", () => {
  it.each([["an hour ahead", 3_600_000], ["an hour behind", -3_600_000]])("do not depend on the clocks of two machines: %s", async (_name, skew) => {
    const cells = new MemoryCells();
    const [a, b] = [await openPage(cells, "a", slow(60, 60)), await openPage(cells, "b")];
    const first = a.patch([box("a1"), box("a2", "side")]);
    while (held(cells).length === 0) await vi.advanceTimersByTimeAsync(5);
    // The other machine has another time, and its clock is set while it waits.
    vi.setSystemTime(Date.now() + skew);
    const second = b.patch([box("b1"), box("b2", "side")]);
    await vi.advanceTimersByTimeAsync(150);
    vi.setSystemTime(Date.now() + skew);
    expect(layersIn(cells).has("b1")).toBe(false);
    expect([await finish(first), await finish(second)]).toMatchObject([{ ok: true }, { ok: true }]);
    for (const [id, layers] of [["hero", ["a1", "b1"]], ["side", ["a2", "b2"]]] as const) for (const layer of layers) expect(layersIn(cells, id).has(layer)).toBe(true);
    expect(JSON.stringify([...cells.cells].filter(([key]) => key.startsWith("lock/")))).not.toMatch(/1[67]\d{11}/);
  });

  it("start again whenever a slow holder goes on", async () => {
    const cells = new MemoryCells();
    // Each answer takes 1.4 seconds. So the whole change takes longer than 5 seconds, and nobody takes the turn away.
    const [a, b] = [await openPage(cells, "a", slow(1400, 1400)), await openPage(cells, "b")];
    const order: string[] = [];
    cells.listeners.add(({ key, source, op }) => void (key.startsWith(FRAME) && op === "set" && order.push(source)));
    const first = a.patch([box("a1"), box("a2", "side")]);
    while (held(cells).length === 0) await vi.advanceTimersByTimeAsync(20);
    const second = b.patch([box("b1"), box("b2", "side")]);
    const answers = [await finish(first), await finish(second)];
    await vi.advanceTimersByTimeAsync(20_000);
    expect(order.slice(0, 2)).toEqual(["a", "a"]);
    for (const [i, name] of (["a", "b"] as const).entries()) {
      const there = [layersIn(cells).has(name + "1"), layersIn(cells, "side").has(name + "2")];
      if (answers[i]!.ok) expect(there).toEqual([true, true]);
      else expect(there[0]).toBe(there[1]);
    }
    expect(answers[0]!.ok || answers[0]!.code === "unconfirmed").toBe(true);
    expect(stored(cells, INDEX).pages[0].frameIds).toEqual(["hero", "side"]);
  });
});

