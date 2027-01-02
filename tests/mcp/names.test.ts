import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { treeProblems } from "../helpers.ts";
import { finish, layersIn, openPage, type Page, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const HERO = "canvas/frame/hero";
const SIDE = "canvas/frame/side";
const box = (id: string, ...children: object[]) => ({ id, name: id, tag: "div", children });
/** What one window writes is stored only after `first` has run in the other one. */
async function twoPages(key = HERO) {
  const cells = new MemoryCells();
  let first: ((other: Page) => Promise<unknown>) | null = null;
  const change = (storage: CanvasStorage): CanvasStorage => ({ ...storage, set: async (at, value, options) => {
    const run = at === key ? first : null;
    if (run) {
      first = null;
      await run(other);
      await other.sync.flush();
    }
    return storage.set(at, value, options);
  } });
  const mine = await openPage(cells, "mine", change);
  const other = await openPage(cells, "other");
  return { cells, mine, other, before: (run: (other: Page) => Promise<unknown>) => void (first = run) };
}

describe("an ID that an agent has chosen", () => {
  it("can be used in every later place of the same call", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    const answer = await finish(page.call("patch_layers", { ops: [
      { op: "insert", parentId: "page-1", node: box("board", box("card", { id: "label", name: "Label", tag: "p", text: "Words" }, { id: "gone", name: "Old part", tag: "p", text: "Goes" })) },
      { op: "update_style", nodeIds: ["card", "label", "title"], styles: { color: "#112233" } },
      { op: "update", find: "gone", text: "Found by its ID" },
      { op: "update", find: "label", attrs: { title: "by ID" } },
      { op: "update", find: { name: "Label", in: "card" }, text: "New words" },
      { op: "update_attrs", find: { like: "label" }, all: true, attrs: { lang: "en" } },
      { op: "duplicate", nodeId: "card", as: "copy" },
      { op: "update", nodeId: "@copy/label", text: "In the copy" },
      { op: "insert", parentId: "card", node: { html: '<section><use-layer id="label"><set id="label">In the reference</set></use-layer></section>' }, as: "part" },
      { op: "replace", nodeId: "card", node: { html: '<article><use-layer id="label"/><em>New part</em></article>' } },
      { op: "update", nodeId: "title", linkToArtboardId: "board" },
      { op: "insert", find: { name: "board" }, node: box("last") },
      { op: "arrange", nodeIds: ["hero", "board"], columns: 1 },
    ] }));
    expect(answer).toMatchObject({ ok: true });
    const ids = answer.value.ids as Record<string, string>;
    expect(Object.keys(ids).sort()).toEqual(["board", "card", "gone", "label", "last"]);
    for (const [chosen, id] of Object.entries(ids)) expect(id).toMatch(new RegExp(`^${chosen}-[0-9a-z]{12}$`));
    const nodes = new Map<string, any>(stored(cells, "canvas/frame/" + ids.board).nodes.map((node: any) => [node.id, node]));
    expect(nodes.get(ids.label!)).toMatchObject({ text: "New words", attrs: { title: "by ID", lang: "en" }, styles: { color: "#112233" } });
    expect([...nodes.values()].map(({ text }) => text).filter(Boolean).sort()).toEqual(["Found by its ID", "In the copy", "New part", "New words"]);
    expect(nodes.has(ids.gone!)).toBe(false);
    expect(nodes.get(ids.board!).children).toContain(ids.last);
    expect(layersIn(cells).get("title").linkToArtboardId).toBe(ids.board);
    expect(treeProblems(page.editor.state.doc)).toEqual([]);
  });

  it("of two agents at once stands for two layers, also if it came with replace", async () => {
    const { cells, mine, other, before } = await twoPages();
    before((page) => page.call("patch_layers", { ops: [{ op: "insert", parentId: "side", node: box("new") }] }));
    const answer = await finish(mine.call("patch_layers", { ops: [{ op: "replace", nodeId: "a", node: box("new") }, { op: "rename", nodeId: "new", name: "Mine" }] }));
    expect(answer).toMatchObject({ ok: true });
    const named = (frame: string) => stored(cells, "canvas/frame/" + frame).nodes.filter(({ id }: { id: string }) => id.startsWith("new-"));
    expect(named("hero")).toMatchObject([{ id: answer.value.ids.new, name: "Mine" }]);
    expect(named("side")).toHaveLength(1);
    expect(named("side")[0].id).not.toBe(answer.value.ids.new);
    await vi.advanceTimersByTimeAsync(2000);
    for (const page of [mine, other]) expect(treeProblems(page.editor.state.doc)).toEqual([]);
  });

  it("that was used in an earlier call is explained when it is not there", async () => {
    const page = await openPage(new MemoryCells(), "one");
    const made = await finish(page.call("patch_layers", { ops: [{ op: "insert", parentId: "row", node: box("card") }] }));
    for (const op of [{ op: "rename", nodeId: "card", name: "x" }, { op: "rename", nodeIds: ["title", "card"], name: "x" }, { op: "insert", parentId: "row", node: { html: '<use-layer id="card"/>' } }]) {
      const answer = await finish(page.call("patch_layers", { ops: [op] }));
      expect(answer).toMatchObject({ ok: false, code: "not_found" });
      expect(answer.message).toContain(made.value.ids.card);
    }
  });
});

describe("copies", () => {
  it("of one layer made twice by one operation have IDs of their own", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    const row = '<use-layer id="row"/>';
    const answer = await finish(page.call("patch_layers", { ops: [{ op: "insert", parentId: "side", node: { html: `<section>${row}${row}</section>` } }] }));
    expect(answer).toMatchObject({ ok: true });
    const ids = stored(cells, SIDE).nodes.map(({ id }: { id: string }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const size = layersIn(cells).get("row").children.length + 1;
    expect(ids).toHaveLength(1 + 1 + 2 * size);
    expect(treeProblems(page.editor.state.doc)).toEqual([]);
    expect(page.editor.state.conflicts).toEqual([]);
  });

  it("keep their IDs when the call runs again because the original has got one more layer", async () => {
    const { cells, mine, before } = await twoPages();
    before((page) => page.call("patch_layers", { ops: [{ op: "insert", parentId: "row", index: 0, node: box("more") }] }));
    const answer = await finish(mine.call("patch_layers", { ops: [{ op: "duplicate", nodeId: "row", copiedIds: true }] }));
    expect(answer).toMatchObject({ ok: true });
    const layers = layersIn(cells);
    for (const [original, copy] of Object.entries<string>(answer.value.copiedIds)) expect([original, layers.get(copy).name.replace(/ copy$/, "")]).toEqual([original, layers.get(original).name]);
    expect(Object.keys(answer.value.copiedIds)).toHaveLength(layers.get("row").children.length + 1);
    expect(treeProblems(mine.editor.state.doc)).toEqual([]);
  });
});

describe("a layer that is found by its name", () => {
  const rename = (nodeId: string, name: string) => (page: Page) => page.call("patch_layers", { ops: [{ op: "rename", nodeId, name }] });
  const paint = (find: unknown, more: object = {}) => ({ ops: [{ op: "update_style", find, styles: { color: "#ff0000" }, ...more }] });

  it("is not changed for another one when somebody gives its name to that", async () => {
    const { cells, mine, other, before } = await twoPages();
    await finish(rename("title", "Target")(other));
    await vi.advanceTimersByTimeAsync(2000);
    before((page) => page.call("patch_layers", { ops: [{ op: "rename", nodeId: "title", name: "Old" }, { op: "rename", nodeId: "b", name: "Target" }] }));
    const answer = await finish(mine.call("patch_layers", paint({ name: "Target" })));
    expect(answer).toMatchObject({ ok: false, code: "conflict", details: { currentRev: { hero: stored(cells, HERO).frame.rev } } });
    expect([...layersIn(cells).values()].filter(({ styles }) => styles.color === "#ff0000")).toEqual([]);
  });

  it("is a conflict when somebody has made a second one or taken the name away, and a mistake if there were two before", async () => {
    for (const make of [(page: Page) => page.call("patch_layers", { ops: [{ op: "insert", parentId: "row", node: box("Target") }] }), rename("title", "Other")]) {
      const { cells, mine, other, before } = await twoPages();
      await finish(rename("title", "Target")(other));
      await vi.advanceTimersByTimeAsync(2000);
      before(make);
      expect(await finish(mine.call("patch_layers", paint({ name: "Target" })))).toMatchObject({ ok: false, code: "conflict" });
      expect([...layersIn(cells).values()].filter(({ styles }) => styles.color === "#ff0000")).toEqual([]);
    }
    const page = await openPage(new MemoryCells(), "one");
    await finish(page.call("patch_layers", { ops: [{ op: "rename", nodeIds: ["a", "b"], name: "Twin" }] }));
    expect(await finish(page.call("patch_layers", paint({ name: "Twin" })))).toMatchObject({ ok: false, code: "ambiguous", details: { total: 2 } });
  });

  it("means with all what fits when the change is stored", async () => {
    const { cells, mine, other, before } = await twoPages();
    await finish(other.call("patch_layers", { ops: [{ op: "rename", nodeId: "title", name: "Target" }] }));
    await vi.advanceTimersByTimeAsync(2000);
    before(rename("b", "Target"));
    const answer = await finish(mine.call("patch_layers", paint({ name: "Target" }, { all: true })));
    expect(answer).toMatchObject({ ok: true, value: { found: [{ op: 0, total: 2 }] } });
    for (const id of ["title", "b"]) expect(layersIn(cells).get(id).styles.color).toBe("#ff0000");
  });

  it("is a conflict when the part of its text that was to be replaced is not there any more", async () => {
    const { cells, mine, before } = await twoPages();
    before((page) => page.call("patch_layers", { ops: [{ op: "update_text", nodeId: "title", text: "Something else" }] }));
    expect(await finish(mine.call("patch_layers", { ops: [{ op: "update_text", nodeId: "title", old: "ell", text: "ull" }] }))).toMatchObject({ ok: false, code: "conflict" });
    expect(layersIn(cells).get("title").text).toBe("Something else");
    expect(await finish(mine.call("patch_layers", { ops: [{ op: "update_text", nodeId: "title", old: "nowhere", text: "x" }] }))).toMatchObject({ ok: false, code: "invalid_op" });
  });

  it("can be in two artboards, of which only one is stored, and the answer says so", async () => {
    const cells = new MemoryCells();
    let isFull = false;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (isFull && key === SIDE) throw new Error("quota_exceeded");
      return storage.set(key, value, options);
    } }));
    isFull = true;
    const answer = await finish(page.call("patch_layers", { ops: [{ op: "update_style", nodeIds: ["title", "side"], styles: { color: "#ff0000" } }] }));
    expect(answer).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: { hero: "stored", side: "refused" } } });
    expect(layersIn(cells).get("title").styles.color).toBe("#ff0000");
  });
});
