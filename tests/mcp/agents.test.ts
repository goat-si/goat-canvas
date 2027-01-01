import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addComment } from "../../src/core/comments.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";
import { ATTEMPTS } from "../../src/storage/agentWrite.ts";
import { type Answer, copiesIn, finish, layersIn, openPage, type Page, shownIn, slow, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const box = (id: string, parentId = "hero") => ({ op: "insert", parentId, node: { id, tag: "div" } });
const text = (nodeId: string, value: string) => ({ op: "update_text", nodeId, text: value });
const style = (nodeId: string, styles: Record<string, string>) => ({ op: "update_style", nodeId, styles });
const said = (answers: readonly Answer[]) => JSON.stringify(answers);
const both = (pages: readonly Page[], ...ops: readonly (readonly unknown[])[]) => finish(Promise.all(ops.map((list, i) => pages[i]!.patch(list))));
const rest = (ms = 5000) => vi.advanceTimersByTimeAsync(ms);
const FRAME = "canvas/frame/";

describe.each([["normal", 0, 4], ["slow", 200, 900]] as const)("two agents on two pages of one storage, %s saves", (_name, min, max) => {
  const open = async () => {
    const cells = new MemoryCells();
    return { cells, pages: [await openPage(cells, "one", slow(min, max)), await openPage(cells, "two", slow(min, max))] as const };
  };
  const agree = async (cells: MemoryCells, pages: readonly Page[]) => {
    await rest();
    const fresh = await openPage(cells, "fresh");
    for (const { editor } of pages) {
      expect(Object.keys(editor.state.doc.nodes).sort()).toEqual(Object.keys(fresh.editor.state.doc.nodes).sort());
      expect(treeProblems(editor.state.doc)).toEqual([]);
      expect(editor.state.conflicts).toEqual([]);
      expect(editor.state.status).toEqual({ state: "saved" });
    }
    expect(copiesIn(cells)).toEqual([]);
  };

  it("keeps the inserts of both in one artboard, stored at the answer", async () => {
    const { cells, pages } = await open();
    for (let round = 0; round < 10; round += 1) {
      const answers = await both(pages, [box(`one-${round}`)], [box(`two-${round}`)]);
      expect(answers.map(({ ok }) => ok), said(answers)).toEqual([true, true]);
      for (const id of [`one-${round}`, `two-${round}`]) expect(layersIn(cells).has(id), id).toBe(true);
    }
    await agree(cells, pages);
  });

  it("joins edits of one layer, and gives the same field to one of them", async () => {
    const { cells, pages } = await open();
    for (let round = 0; round < 10; round += 1) {
      const apart = await both(pages, [style("title", { color: `#00000${round}` })], [style("title", { opacity: `0.${round + 1}` })]);
      expect(apart.map(({ ok }) => ok), said(apart)).toEqual([true, true]);
      expect(layersIn(cells).get("title").styles).toMatchObject({ color: `#00000${round}`, opacity: `0.${round + 1}` });
      await rest();
      const same = await both(pages, [text("title", `One ${round}`)], [text("title", `Two ${round}`)]);
      expect(same.filter(({ ok }) => ok), said(same)).toHaveLength(1);
      expect(layersIn(cells).get("title").text).toBe(same[0]!.ok ? `One ${round}` : `Two ${round}`);
      expect(same.find(({ ok }) => !ok)).toMatchObject({ code: "conflict", details: { currentRev: { hero: expect.any(Number) } } });
      await rest();
    }
    await agree(cells, pages);
  });

  it("does not let different artboards disturb each other", async () => {
    const { cells, pages } = await open();
    for (let round = 0; round < 10; round += 1) {
      const answers = await both(pages, [box(`one-${round}`)], [box(`two-${round}`, "side")]);
      expect(answers.map(({ ok }) => ok), said(answers)).toEqual([true, true]);
      expect([layersIn(cells).has(`one-${round}`), layersIn(cells, "side").has(`two-${round}`)]).toEqual([true, true]);
    }
    await agree(cells, pages);
  });

  it("lets either the insert or the delete of its parent happen", async () => {
    const { cells, pages } = await open();
    for (let round = 0; round < 10; round += 1) {
      expect(await finish(pages[round % 2]!.patch([box(`parent-${round}`)]))).toMatchObject({ ok: true });
      await rest();
      const [insert, remove] = await both(pages, [box(`child-${round}`, `parent-${round}`)], [{ op: "delete", nodeId: `parent-${round}` }]) as [Answer, Answer];
      expect([insert.ok, remove.ok].filter(Boolean), said([insert, remove])).toHaveLength(1);
      expect([layersIn(cells).has(`parent-${round}`), layersIn(cells).has(`child-${round}`)]).toEqual([insert.ok, insert.ok]);
      expect(insert.ok ? remove : insert).toMatchObject({ code: "conflict", details: { currentRev: { hero: expect.any(Number) } } });
    }
    await agree(cells, pages);
  });
});

describe("an agent's answer", () => {
  /** Runs `before` once, right before the first write of `key` reaches the storage. */
  const ahead = (key: string, before: (storage: CanvasStorage) => Promise<unknown>) => (storage: CanvasStorage): CanvasStorage => {
    let armed = true;
    const first = async (at: string) => {
      if (!armed || at !== key || !ready) return;
      armed = false;
      await before(storage);
    };
    return { ...storage, set: async (at, value, options) => (await first(at), storage.set(at, value, options)), delete: async (at, options) => (await first(at), storage.delete(at, options)) };
  };
  let ready = false;
  beforeEach(() => void (ready = false));

  it("is a conflict with the present revision for a stale expectedRev, and nothing is stored", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one", slow(50, 300)), await openPage(cells, "two", slow(50, 300))];
    const expectedRev = two.editor.state.doc.frames.hero!.rev;
    const [first, second] = await finish(Promise.all([one.patch([box("a1")], expectedRev), two.patch([box("b1")], expectedRev)]));
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    const [loser, page] = first.ok ? [second, two] : [first, one];
    expect(loser).toMatchObject({ code: "conflict", details: { currentRev: { hero: page.editor.state.doc.frames.hero!.rev } } });
    expect(layersIn(cells).has(first.ok ? "b1" : "a1")).toBe(false);
    expect(await finish(page.patch([box("again")], loser.details.currentRev))).toMatchObject({ ok: true });
  });

  it("holds for six agents at once, and gives up after a bounded number of tries", async () => {
    const cells = new MemoryCells();
    const pages: Page[] = [];
    for (let i = 0; i < 6; i += 1) pages.push(await openPage(cells, `page-${i}`, slow(20, 200)));
    const answers = await finish(Promise.all(pages.map((page, i) => page.patch([box(`six-${i}`)]))));
    expect(answers.every(({ ok }) => ok), said(answers)).toBe(true);
    expect([...layersIn(cells).keys()].filter((id) => id.startsWith("six-"))).toHaveLength(6);

    let writes = 0;
    const key = `${FRAME}hero`;
    const unlucky = await openPage(cells, "unlucky", (storage) => ({ ...storage, set: async (at, value, options) => {
      if (ready && at === key) {
        writes += 1;
        const now = stored(cells, key);
        await pages[0]!.storage.set(key, JSON.stringify({ ...now, frame: { ...now.frame, y: writes } }));
      }
      return storage.set(at, value, options);
    } }));
    ready = true;
    const answer = await finish(unlucky.patch([box("never")]));
    expect(answer).toMatchObject({ ok: false, code: "conflict", details: { currentRev: { hero: expect.any(Number) } } });
    expect(writes).toBe(ATTEMPTS);
    expect(layersIn(cells).has("never")).toBe(false);
    expect(shownIn(unlucky).has("never")).toBe(false);
  });

  it("says after 10 seconds that a slow save is not confirmed, and the change then arrives once and as one undo step", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (ready) await new Promise((resolve) => setTimeout(resolve, 13_000));
      return storage.set(key, value, options);
    } }));
    ready = true;
    const start = Date.now();
    const answer = await finish(page.patch([box("late"), text("title", "Late")]));
    expect(Date.now() - start).toBeLessThan(11_000);
    expect(answer).toMatchObject({ ok: false, code: "unconfirmed", details: { artboards: { hero: "unknown" }, ids: { late: expect.stringMatching(/^late-/) } } });
    expect(answer.message).toContain("reading it once more");
    expect(answer.message).not.toContain("Nothing was applied");
    // A call that only waited behind it was never sent, and says so.
    const waiting = page.patch([box("behind")]);
    await rest(4000);
    expect(layersIn(cells).has("late")).toBe(true);
    expect(page.editor.state.doc.nodes.title!.text).toBe("Late");
    expect(page.editor.state.history.past).toHaveLength(1);
    page.editor.undo();
    expect([shownIn(page).has("late"), page.editor.state.doc.nodes.title!.text]).toEqual([false, "Hello"]);
    const second = await finish(waiting);
    await rest(60_000);
    expect(second).toMatchObject({ code: "unconfirmed", details: { artboards: { hero: "unknown" } } });
    expect(layersIn(cells).has("behind")).toBe(true);
  });

  it("is not_saved when the call only waited, and nothing is applied later", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", (storage) => ({ ...storage, getWithRev: (key) => (ready ? new Promise(() => {}) : storage.getWithRev(key)) }));
    const other = await openPage(cells, "two");
    ready = true;
    await finish(other.patch([text("title", "News")]));
    const answer = await finish(page.patch([box("never")]));
    expect(answer).toMatchObject({ ok: false, code: "not_saved", message: expect.stringContaining("Nothing was applied") });
    ready = false;
    await rest(120_000);
    expect(layersIn(cells).has("never")).toBe(false);
    expect(page.editor.state.doc.nodes.title!.text).toBe("News");
    expect(shownIn(page).has("never")).toBe(false);
  });

  it("finds out what became of a write whose answer was lost, and never makes the change twice", async () => {
    const cells = new MemoryCells();
    let lose = 0;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (ready && lose-- > 0) {
        await onTop?.();
        throw new Error("storage_failed");
      }
      return result;
    } }));
    let onTop: (() => Promise<unknown>) | null = null;
    const other = await openPage(cells, "two");
    ready = true;
    lose = 1;
    const insert = { op: "insert", parentId: "hero", node: { tag: "p", text: "Once" } };
    expect(await finish(page.patch([insert]))).toMatchObject({ ok: true });
    await rest();
    // Someone builds on the write before it can be looked up. What they have stored names the agent's edit, so it has arrived.
    lose = 1;
    onTop = () => other.byHand([style("b", { color: "#123456" })]);
    expect(await finish(page.patch([{ ...insert, node: { tag: "p", text: "Twice?" } }]))).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
    await rest(30_000);
    const texts = [...layersIn(cells).values()].map((node) => node.text);
    expect(texts.filter((item) => item === "Once")).toHaveLength(1);
    expect(texts.filter((item) => item === "Twice?")).toHaveLength(1);
    expect(Object.values(page.editor.state.doc.nodes).filter((node) => node.text === "Twice?")).toHaveLength(1);
  });

  it("does not bring back a new artboard that someone deleted after an unclear write", async () => {
    const cells = new MemoryCells();
    let made = "";
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (!key.startsWith(`${FRAME}new-`)) return result;
      made = key;
      await storage.delete(key);
      throw new Error("storage_failed");
    } }));
    const answer = await finish(page.patch([box("new", "page-1")]));
    expect(answer).toMatchObject({ ok: false, code: "unconfirmed", details: { artboards: { [made.slice(FRAME.length)]: "unknown" }, pageList: "not_tried" } });
    await rest(30_000);
    expect(cells.cells.get(made)!.value).toBeNull();
    expect(shownIn(page).has("new")).toBe(false);
  });

  it("keeps the first artboard when the storage refuses the second, and says what is left to do", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: (key, value, options) => (ready && key === `${FRAME}side` ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)) }));
    ready = true;
    const answer = await finish(page.patch([box("first"), box("second", "side")]));
    expect(answer).toMatchObject({ ok: false, code: "partly_saved", message: expect.stringContaining("The storage is full"), details: { artboards: { hero: "stored", side: "refused" }, createdIds: [expect.stringMatching(/^first-/)] } });
    await rest(30_000);
    expect([layersIn(cells).has("first"), layersIn(cells, "side").has("second"), shownIn(page).has("first"), shownIn(page).has("second")]).toEqual([true, false, true, false]);
    expect(page.editor.state.status).toEqual({ state: "saved" });
    page.editor.undo();
    expect(shownIn(page).has("first")).toBe(false);
    ready = false;
    expect(await finish(page.patch([box("second", "side")]))).toMatchObject({ ok: true });
  });

  it("is not_saved when the storage refuses the first artboard, and nothing is applied", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: (key, value, options) => (ready ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)) }));
    const before = page.editor.state.doc;
    ready = true;
    const answer = await finish(page.patch([box("first"), box("second", "side")]));
    expect(answer).toMatchObject({ ok: false, code: "not_saved", message: expect.stringContaining("Nothing was applied"), details: { reason: "quota_exceeded", artboards: { hero: "refused", side: "not_tried" } } });
    await rest(30_000);
    expect(page.editor.state.doc.nodes).toEqual(before.nodes);
  });

  it("puts the rest on top when the second artboard changes between the two writes", async () => {
    const cells = new MemoryCells();
    const other = await openPage(cells, "two");
    const page = await openPage(cells, "one", ahead(`${FRAME}side`, () => other.byHand([style("side", { color: "#00aa00" })])));
    ready = true;
    const answer = await finish(page.patch([box("first"), box("second", "side")]));
    expect(answer).toMatchObject({ ok: true });
    await rest();
    expect([...layersIn(cells).keys()].filter((id) => id.startsWith("first"))).toHaveLength(1);
    expect(layersIn(cells, "side").get("side").styles).toMatchObject({ color: "#00aa00" });
    expect(layersIn(cells, "side").has("second")).toBe(true);
    expect(page.editor.state.history.past).toHaveLength(1);
  });

  it("holds an expectedRev to both artboards, also when only the second has changed", async () => {
    const cells = new MemoryCells();
    const other = await openPage(cells, "two");
    const page = await openPage(cells, "one", ahead(`${FRAME}side`, () => other.byHand([style("side", { color: "#00aa00" })])));
    const { hero, side } = page.editor.state.doc.frames;
    ready = true;
    const answer = await finish(page.patch([box("first"), box("second", "side")], { hero: hero!.rev, side: side!.rev }));
    await rest();
    const now = page.editor.state.doc.frames;
    expect(answer).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: { hero: "stored", side: "conflict" }, currentRev: { hero: now.hero!.rev, side: now.side!.rev } } });
    expect([layersIn(cells).has("first"), layersIn(cells, "side").has("second")]).toEqual([true, false]);
    expect(await finish(page.patch([box("second", "side")], answer.details.currentRev.side))).toMatchObject({ ok: true });
  });

  it("keeps the first artboard when both changed the same thing in the second", async () => {
    const cells = new MemoryCells();
    const other = await openPage(cells, "two");
    const page = await openPage(cells, "one", ahead(`${FRAME}side`, () => other.byHand([style("side", { color: "#00aa00" })])));
    ready = true;
    expect(await finish(page.patch([box("first"), style("side", { color: "#0000aa" })]))).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: { hero: "stored", side: "conflict" } } });
    await rest();
    expect([layersIn(cells).has("first"), layersIn(cells, "side").get("side").styles.color]).toEqual([true, "#00aa00"]);
    expect(shownIn(page).has("first")).toBe(true);
  });

  it("shows a layer once, in its new artboard, when the old one could not be saved", async () => {
    const cells = new MemoryCells();
    const other = await openPage(cells, "two");
    let refuse = true;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (!ready || key !== `${FRAME}hero` || !refuse) return storage.set(key, value, options);
      // The layer is in its new home by now. Another window sees that and saves the old one without it.
      refuse = false;
      await vi.advanceTimersByTimeAsync(0);
      await other.byHand([box("other", "hero")]);
      throw new Error("quota_exceeded");
    } }));
    ready = true;
    const answer = await finish(page.patch([{ op: "move", nodeId: "title", parentId: "side" }]));
    expect(answer).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: { side: "stored", hero: "refused" } } });
    await rest();
    const fresh = await openPage(cells, "fresh");
    for (const { editor } of [page, other, fresh]) expect(editor.state.doc.nodes.title).toMatchObject({ parentId: "side", text: "Hello" });
  });

  it("names the part that stays when someone has already built on it", async () => {
    const cells = new MemoryCells();
    const other = await openPage(cells, "two");
    const page = await openPage(cells, "one", ahead(`${FRAME}side`, async () => {
      await vi.advanceTimersByTimeAsync(0);
      await other.byHand([box("on-top", "first")]);
      await other.byHand([style("side", { color: "#00aa00" })]);
    }));
    ready = true;
    const answer = await finish(page.patch([box("first"), style("side", { color: "#0000aa" })]));
    expect(answer).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: { hero: "stored", side: "conflict" } } });
    await rest();
    expect([layersIn(cells).has("first"), layersIn(cells).has("on-top"), layersIn(cells, "side").get("side").styles.color]).toEqual([true, true, "#00aa00"]);
    expect(page.editor.state.doc.nodes["on-top"]).toBeDefined();
  });

  it("notices that an artboard it only read has changed, and gives layers an ID that nobody else can have", async () => {
    const cells = new MemoryCells();
    const other = await openPage(cells, "two");
    // This page never hears of a change by itself.
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {} }));
    await finish(page.call("create_component", { nodeId: "row" }));
    await rest();
    await finish(other.patch([{ op: "delete", nodeId: "row" }]));
    const { hero, side } = page.editor.state.doc.frames;
    expect(await finish(page.call("instantiate_component", { nodeId: "row", parentId: "side", expectedRev: { hero: hero!.rev, side: side!.rev } }))).toMatchObject({ ok: false, code: "conflict" });
    expect(layersIn(cells, "side").size).toBe(1);
    await finish(other.patch([box("card")]));
    expect(await finish(page.patch([box("card", "side"), text("card", "Mine")]))).toMatchObject({ ok: true, value: { ids: { card: expect.stringMatching(/^card-[0-9a-z]{12}$/) } } });
    expect(layersIn(cells).get("card").id).not.toBe(layersIn(cells, "side").get("card").id);
    expect(layersIn(cells, "side").get("card").text).toBe("Mine");
  });

  it("stays not_found for a layer that never was there, and warns where nothing is shared", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    expect(await finish(page.patch([text("nope", "x")]))).toMatchObject({ ok: false, code: "not_found" });
    const alone = await openPage(new MemoryCells(), "one", (storage) => ({ ...storage, kind: "memory" }));
    expect((await finish(alone.patch([box("x")]))).value).toMatchObject({ applied: 1, warning: expect.stringContaining("no storage") });
    expect((await finish(page.patch([box("x")]))).value).not.toHaveProperty("warning");
  });
});

describe("an agent and a person", () => {
  const person = (page: Page, ops: readonly any[], label = "Mine") => page.editor.edit(ops, label);

  it("gives the same words to the person: typing, unsaved, and typed while the agent's save is on its way", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", slow(200, 400));
    page.editor.startTyping({ id: "title", before: "Hello", now: () => "Hello, wor" });
    expect(await finish(page.patch([text("title", "Agent")]))).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("typing"), details: { currentRev: { hero: expect.any(Number) } } });
    expect(await finish(page.patch([{ op: "delete", nodeId: "title" }]))).toMatchObject({ ok: false, code: "conflict" });
    expect(await finish(page.patch([style("title", { color: "#ff0000" })]))).toMatchObject({ ok: true });
    page.editor.stopTyping();

    person(page, [text("title", "Typed")]);
    expect(await finish(page.patch([text("title", "Agent")]))).toMatchObject({ ok: false, code: "conflict", details: { fields: expect.arrayContaining(["text"]) } });
    expect(layersIn(cells).get("title").text).toBe("Typed");

    await rest();
    const answer = page.patch([text("title", "Agent")]);
    await vi.advanceTimersByTimeAsync(100);
    person(page, [text("title", "Typed again")]);
    // The agent's words were stored a moment before. The person has written last, and undo leads back to the agent's.
    expect(await finish(answer)).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
    await rest();
    expect(page.editor.state.doc.nodes.title!.text).toBe("Typed again");
    expect(layersIn(cells).get("title").text).toBe("Typed again");
    page.editor.undo();
    page.editor.undo();
    expect(page.editor.state.doc.nodes.title!.text).toBe("Typed");
    page.editor.redo();
    page.editor.redo();
    await rest();
    expect(page.editor.state.conflicts).toEqual([]);
    expect(copiesIn(cells)).toEqual([]);
    // Whoever has read the person's words may replace them.
    expect(await finish(page.patch([text("title", "Agreed")], page.editor.state.doc.frames.hero!.rev))).toMatchObject({ ok: true });
  });

  it("joins an edit the person makes during an agent's save, and undoes each in turn", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", slow(300, 500));
    person(page, [{ op: "rename", nodeId: "title", name: "Before" }], "Before");
    const answer = page.patch([box("agent-box"), { op: "move", nodeId: "b", parentId: "row", index: 0 }]);
    await rest(1200);
    person(page, [{ op: "insert", parentId: "row", node: { id: "mine", tag: "p", text: "Mine" } }], "During");
    expect(await finish(answer)).toMatchObject({ ok: true });
    await rest();
    const { doc } = page.editor.state;
    expect(doc.nodes.row!.children).toEqual(["b", "a", "mine"]);
    expect([layersIn(cells).has("agent-box"), layersIn(cells).has("mine")]).toEqual([true, true]);
    expect(page.editor.state.history.past.map(({ label }) => label)).toEqual(["Before", "Agent edit", "During"]);
    page.editor.undo();
    expect(page.editor.state.doc.nodes.mine).toBeUndefined();
    expect(page.editor.state.doc.nodes.row!.children).toEqual(["b", "a"]);
    page.editor.undo();
    expect(page.editor.state.doc.nodes.row!.children).toEqual(["a", "b"]);
    expect(shownIn(page).has("agent-box")).toBe(false);
    page.editor.undo();
    expect(page.editor.state.doc.nodes.title!.name).toBe("Title");
    for (let i = 0; i < 3; i += 1) page.editor.redo();
    expect(page.editor.state.doc.nodes.row!.children).toEqual(["b", "a", "mine"]);
    await rest();
    expect(copiesIn(cells)).toEqual([]);
    expect(layersIn(cells).get("row").children).toEqual(["b", "a", "mine"]);
  });

  it("does not undo an agent's insert that another agent has worked on since", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    await finish(one.patch([{ op: "insert", parentId: "hero", node: { id: "note", tag: "p", text: "First" } }]));
    await rest();
    await finish(two.patch([text("note", "Second")]));
    await rest();
    one.editor.undo();
    expect(shownIn(one).get("note").text).toBe("Second");
  });

  it("merges comments on both pages, keeps a reopened thread open and never cuts a full one", async () => {
    const cells = new MemoryCells();
    const start = addComment(sampleDoc(), { pageId: "page-1", nodeId: "title" }, "JUN", "First", 1);
    const id = start.comment.id;
    const pages = [await openPage(cells, "one", slow(50, 300), () => start.doc), await openPage(cells, "two", slow(50, 300))];
    const answers = await finish(Promise.all(pages.map((page, i) => page.call("comments", { action: "reply", commentId: id, body: `From ${i}` }))));
    expect(answers.every(({ ok }) => ok), said(answers)).toBe(true);
    expect(stored(cells, `canvas/comment/${id}`).comment.messages.map((item: any) => item.body).sort()).toEqual(["First", "From 0", "From 1"]);
    await finish(pages[0]!.call("comments", { action: "resolve", commentId: id }));
    await rest();
    pages[0]!.editor.resolve(id, false);
    await finish(pages[1]!.call("comments", { action: "reply", commentId: id, body: "Meanwhile" }));
    await rest();
    expect(stored(cells, `canvas/comment/${id}`).comment).toMatchObject({ resolved: false, messages: expect.arrayContaining([expect.objectContaining({ body: "Meanwhile" })]) });

    const gone = await finish(Promise.all([pages[0]!.patch([{ op: "delete", nodeId: "b" }]), pages[1]!.call("comments", { action: "add", id: "b", body: "Here" })]));
    if (!gone[1].ok) expect(gone[1]).toMatchObject({ code: "conflict", details: { currentRev: { hero: expect.any(Number) } } });
    expect(gone[0].ok || gone[1].ok).toBe(true);

    const { comment } = stored(cells, `canvas/comment/${id}`);
    await finish(pages[0]!.storage.set(`canvas/comment/${id}`, JSON.stringify({ v: 1, comment: { ...comment, messages: Array.from({ length: 500 }, (_, i) => ({ id: `m${i}`, author: "A", body: "x", at: i })) } })));
    await rest();
    expect(await finish(pages[1]!.call("comments", { action: "reply", commentId: id, body: "One too many" }))).toMatchObject({ ok: false, code: "thread_full" });
  });
});
