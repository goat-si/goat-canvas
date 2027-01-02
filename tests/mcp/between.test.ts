import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { busyDoc } from "../facts.ts";
import { treeProblems } from "../helpers.ts";
import { finish, layersIn, openPage, realId, shownIn, slow, stored, typeInto } from "../page.ts";

const FRAME = "canvas/frame/";
const INDEX = "canvas/index";
const box = (id: string, parentId = "hero", index?: number) => ({ op: "insert", parentId, index, node: { id, tag: "div" } });
const text = (value: string, nodeId = "title") => ({ op: "update_text", nodeId, text: value });
const del = (nodeId: string) => ({ op: "delete", nodeId });
const style = (nodeId: string, color: string) => ({ op: "update_style" as const, nodeId, styles: { color } });
const move = (nodeId: string, parentId: string, index?: number) => ({ op: "move", nodeId, parentId, index });

async function pages<const N extends string>(...names: N[]) {
  const cells = new MemoryCells();
  const open: Awaited<ReturnType<typeof openPage>>[] = [];
  for (const name of names) open.push(await openPage(cells, name));
  return { cells, open };
}

/** What can happen between two writes of one tool call, or between a write and its answer. */
describe("an agent's change that others come in between", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("says what was stored, also if someone else has deleted the first part before the second was written", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementation(async (key, value, options) => {
      if (key === FRAME + "side") expect(await b!.byHand([del("first")])).toMatchObject({ ok: true });
      return send(key, value, options);
    });
    const answer = await finish(a!.patch([box("first"), box("second", "side")]));
    // Both artboards were stored. What others do with them after that is a change of their own, and nobody brings the layer back.
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored", side: "stored" } } });
    await vi.advanceTimersByTimeAsync(2000);
    expect([layersIn(cells).has("first"), layersIn(cells, "side").has("second"), shownIn(a!).has("first")]).toEqual([false, true, false]);
  });

  it.each([false, true])("is a conflict if someone else deletes the artboard first (the storage throws: %s)", async (throws) => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const expectedRev = a!.editor.state.doc.frames.side!.rev;
    const send = a!.storage.delete;
    vi.spyOn(a!.storage, "delete").mockImplementationOnce(async (key, options) => {
      expect(await b!.byHand([del("side")])).toMatchObject({ ok: true });
      const deleted = await send(key, options);
      if (!deleted && throws) throw new Error("conflict");
      return deleted;
    });
    const answer = await finish(a!.patch([del("side")], expectedRev));
    expect(stored(cells, FRAME + "side")).toBeNull();
    expect(answer).toMatchObject({ code: "conflict", details: { currentRev: { side: null } } });
  });

  it("does not bring back with undo what someone else has deleted", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.delete;
    vi.spyOn(a!.storage, "delete").mockImplementationOnce(async (key, options) => {
      expect(await b!.byHand([del("side")])).toMatchObject({ ok: true });
      return send(key, options);
    });
    await finish(a!.patch([del("side")]));
    a!.editor.undo();
    await finish(a!.sync.flush());
    expect(stored(cells, FRAME + "side")).toBeNull();
  });

  it("leaves the page order alone if the artboard cannot be deleted", async () => {
    const { cells, open: [a] } = await pages("a");
    const send = a!.storage.set;
    const write = vi.spyOn(a!.storage, "set").mockImplementation(send);
    vi.spyOn(a!.storage, "delete").mockRejectedValue(new Error("rate_limited"));
    const answer = await finish(a!.patch([del("hero")]));
    expect(answer).toMatchObject({ code: "not_saved", details: { artboards: { hero: "refused" }, pageList: "not_tried" } });
    expect(write).not.toHaveBeenCalled();
    const fresh = await openPage(cells, "fresh");
    expect(fresh.editor.state.doc.pages[0]!.frameIds).toEqual(["hero", "side"]);
  });

  it("counts as stored if the answer got lost and someone has built on it, and can be undone", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementationOnce(async (key, value, options) => {
      await send(key, value, options);
      expect(await b!.byHand([style("title", "red")])).toMatchObject({ ok: true });
      throw new Error("storage_timeout");
    });
    expect(await finish(a!.patch([text("From A")]))).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
    await finish(a!.sync.flush());
    expect(layersIn(cells).get("title")).toMatchObject({ text: "From A", styles: { color: "red" } });
    a!.editor.undo();
    await finish(a!.sync.flush());
    expect(layersIn(cells).get("title")).toMatchObject({ text: "Hello", styles: { color: "red" } });
  });

  it("answers with a revision that the same page takes next, also if the person edits another artboard meanwhile", async () => {
    const { open: [a] } = await pages("a");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementationOnce((key, value, options) => {
      a!.editor.edit([style("side", "red")], "Person");
      return send(key, value, options);
    });
    const first = await finish(a!.patch([text("First")]));
    expect(first).toMatchObject({ ok: true });
    expect(await finish(a!.patch([text("Second")], first.value.rev.hero))).toMatchObject({ ok: true });
  });

  it("hears of the newer revision even if that is held back while the person types", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    typeInto(a!, "title").write("My words");
    const expectedRev = a!.editor.state.doc.frames.hero!.rev;
    expect(await finish(b!.patch([del("title")]))).toMatchObject({ ok: true });
    const answer = await finish(a!.patch([box("new")], expectedRev));
    expect(answer).toMatchObject({ code: "conflict", details: { currentRev: { hero: stored(cells, FRAME + "hero").frame.rev } } });
  });

  it("does not replace words of the person that the storage has refused, even with the right revision", async () => {
    const { open: [a] } = await pages("a");
    a!.editor.edit([{ op: "update_text", nodeId: "title", text: "My unsaved words" }], "Person");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementation(async (key, value, options) => {
      if (value.includes("My unsaved words")) throw new Error("quota_exceeded");
      return send(key, value, options);
    });
    const answer = await finish(a!.patch([text("Agent")], a!.editor.state.doc.frames.hero!.rev));
    expect([answer.ok, a!.editor.state.doc.nodes.title!.text]).toEqual([false, "My unsaved words"]);
  });

  it("does not restore an artboard that someone else has deleted", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.delete;
    vi.spyOn(a!.storage, "delete").mockImplementation(async (key, options) => {
      if (key === FRAME + "side") throw new Error("quota_exceeded");
      if (key === FRAME + "hero") expect(await b!.byHand([del("hero")])).toMatchObject({ ok: true });
      return send(key, options);
    });
    expect((await finish(a!.patch([del("hero"), del("side")]))).ok).toBe(false);
    expect(stored(cells, FRAME + "hero")).toBeNull();
  });

  it("says that the first artboard was stored, also if someone has removed the layer again", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementation(async (key, value, options) => {
      if (key === FRAME + "side") {
        expect(await b!.byHand([del("first")])).toMatchObject({ ok: true });
        throw new Error("quota_exceeded");
      }
      return send(key, value, options);
    });
    const answer = await finish(a!.patch([box("first"), box("second", "side")]));
    expect([layersIn(cells).has("first"), layersIn(cells, "side").has("second")]).toEqual([false, false]);
    expect(answer).toMatchObject({ code: "partly_saved", details: { artboards: { hero: "stored", side: "refused" } } });
  });

  it("does not hold up the person's saves, neither before nor after it has answered", async () => {
    const { cells, open: [a] } = await pages("a");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementation((key, value, options) => (key === FRAME + "hero" ? new Promise(() => {}) : send(key, value, options)));
    const answer = a!.patch([text("Agent")]);
    await vi.advanceTimersByTimeAsync(1);
    a!.editor.edit([style("side", "red")], "Person");
    await vi.advanceTimersByTimeAsync(2000);
    expect(layersIn(cells, "side").get("side").styles.color).toBe("red");
    expect(await finish(answer)).toMatchObject({ code: "unconfirmed", details: { artboards: { hero: "unknown" } } });
    a!.editor.edit([style("side", "blue")], "Person");
    await vi.advanceTimersByTimeAsync(2000);
    expect(layersIn(cells, "side").get("side").styles.color).toBe("blue");
  });

  it("leaves a new artboard in place that someone else has linked to since", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementation(async (key, value, options) => {
      if (key !== INDEX) return send(key, value, options);
      expect(await b!.byHand([{ op: "set_link", nodeId: "title", linkToArtboardId: "new-frame" }])).toMatchObject({ ok: true });
      throw new Error("quota_exceeded");
    });
    const answer = await finish(a!.patch([box("new-frame", "page-1")]));
    const id = answer.details.ids["new-frame"];
    expect(layersIn(cells).get("title").linkToArtboardId).toBe(id);
    expect(stored(cells, FRAME + id)).not.toBeNull();
    expect(answer).toMatchObject({ code: "partly_saved", message: expect.stringContaining("Do not insert them again"), details: { artboards: { [id]: "stored" }, pageList: "refused" } });
  });

  it("keeps the IDs it has made when it runs again", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    await finish(b!.patch([box("source", "side")]));
    const send = a!.storage.set;
    let seen: string | undefined;
    vi.spyOn(a!.storage, "set").mockImplementation(async (key, value, options) => {
      if (key === FRAME + "side" && seen === undefined) {
        seen = [...layersIn(cells).values()].find((node) => node.name === "Generated insert")?.id;
        expect(seen).toBeDefined();
        expect(await b!.byHand([box("child", "source")])).toMatchObject({ ok: true });
      }
      return send(key, value, options);
    });
    const answer = await finish(a!.patch([{ op: "duplicate", nodeId: "source" }, { op: "insert", parentId: "hero", node: { tag: "div", name: "Generated insert" } }]));
    expect(answer).toMatchObject({ ok: true });
    expect(answer.value.created[1]).toBe(seen);
  });

  it("does not move a layer that someone else has just moved in the same list", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    await finish(a!.patch([box("c", "row")]));
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementationOnce(async (key, value, options) => {
      expect(await b!.byHand([move("a", "row", 1)])).toMatchObject({ ok: true });
      return send(key, value, options);
    });
    const answer = await finish(a!.patch([move("a", "row", 2)]));
    expect({ code: answer.code, children: layersIn(cells).get("row").children }).toEqual({ code: "conflict", children: ["b", "a", layersIn(cells).get("c").id] });
  });

  it("keeps the newest words of a layer that is on its way to another artboard", async () => {
    const { cells, open: [a, b, c] } = await pages("a", "b", "c");
    const sendA = a!.storage.set;
    const sendB = b!.storage.set;
    const arrived = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let arranged: unknown;
    let moving: Promise<unknown> | undefined;
    vi.spyOn(b!.storage, "set").mockImplementation(async (key, value, options) => {
      if (key === FRAME + "hero") {
        arranged = await c!.byHand([text("Newer in side")]);
        arrived.resolve();
        await resume.promise;
      }
      return sendB(key, value, options);
    });
    vi.spyOn(a!.storage, "set").mockImplementationOnce(async (key, value, options) => {
      moving = b!.byHand([move("title", "side"), text("Moved by B")]);
      await arrived.promise;
      return sendA(key, value, options);
    });
    const answer = await finish(a!.patch([text("Agent A")]));
    const fresh = await openPage(cells, "fresh");
    resume.resolve();
    await finish(moving!);
    expect(arranged).toMatchObject({ ok: true });
    expect(fresh.editor.state.doc.nodes.title).toMatchObject({ parentId: "side", text: "Newer in side" });
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
    const last = await openPage(cells, "last");
    expect(last.editor.state.doc.nodes.title).toMatchObject({ parentId: "side", text: "Newer in side" });
  });

  it("shows a layer once, in its new artboard, if a person deletes it in the old one at the same moment", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.set;
    vi.spyOn(a!.storage, "set").mockImplementationOnce(async (key, value, options) => {
      expect(key).toBe(FRAME + "side");
      expect(await b!.byHand([del("title")])).toMatchObject({ ok: true });
      return send(key, value, options);
    });
    expect(await finish(a!.patch([move("title", "side")]))).toMatchObject({ code: "partly_saved", details: { artboards: { side: "stored", hero: "conflict" } } });
    await finish(a!.sync.flush());
    await vi.advanceTimersByTimeAsync(2000);
    expect([layersIn(cells).has("title"), layersIn(cells, "side").has("title")]).toEqual([false, true]);
    for (const { editor } of [a!, b!, await openPage(cells, "fresh")]) expect(editor.state.doc.nodes.title).toMatchObject({ parentId: "side", text: "Hello" });
  });

  it("reaches the instances of a component although half of someone else's change was in one of them", async () => {
    const cells = new MemoryCells();
    const a = await openPage(cells, "a", slow(20, 20));
    await finish(a.patch([{ op: "create_component", nodeId: "row" }]));
    await finish(a.patch([{ op: "instantiate_component", nodeId: "row", parentId: "side" }]));
    await vi.advanceTimersByTimeAsync(1000);
    const other = memoryStorage(cells, "b");
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementationOnce(async (key, value, options) => {
      expect(key).toBe(FRAME + "hero");
      const done = await send(key, value, options);
      // Someone else has put a layer into the component. Its master is refused, so the instance goes back to what it was.
      const was = cells.cells.get(FRAME + "side")!.value!;
      const record = JSON.parse(was);
      const instance = record.nodes.find(({ instanceOf }: any) => instanceOf === "row");
      instance.children.push("copy-new");
      record.nodes.push({ id: "copy-new", tag: "div", name: "New", parentId: instance.id, children: [], styles: {}, attrs: {}, sourceId: "new" });
      await other.set(FRAME + "side", JSON.stringify(record));
      setTimeout(() => void other.set(FRAME + "side", was), 70);
      return done;
    });
    expect(await finish(a.patch([del("a")]))).toMatchObject({ ok: true });
    const copies = [...layersIn(cells, "side").values()].flatMap(({ sourceId }) => sourceId ?? []);
    expect([layersIn(cells).get("row").children, copies]).toEqual([["b"], ["b"]]);
  });

  it("leaves a layer where the person puts it while its group goes to another artboard", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    await finish(a!.patch([box("group", "side"), box("one", "group"), box("two", "group")]));
    const read = a!.storage.getWithRev;
    let moved = false;
    vi.spyOn(a!.storage, "getWithRev").mockImplementation(async (key) => {
      // Everything is stored, and the screen does not show it yet.
      if (!moved && layersIn(cells).has("group") && !layersIn(cells, "side").has("group")) {
        moved = true;
        a!.editor.edit([{ op: "move", nodeId: shownIn(a!).get("one").id, parentId: "side" }], "Person");
      }
      return read(key);
    });
    expect(await finish(a!.patch([move("group", "hero")]))).toMatchObject({ ok: true });
    expect(await finish(b!.patch([style("title", "red")]))).toMatchObject({ ok: true });
    await finish(a!.sync.flush());
    const nodes = shownIn(await openPage(cells, "fresh"));
    expect([moved, nodes.get("group").parentId, nodes.get("one").parentId, nodes.get("two").parentId]).toEqual([true, "hero", "side", nodes.get("group").id]);
    expect(shownIn(a!).get("one").parentId).toBe("side");
  });

  it("does not take a bare expectedRev for the artboard that the layer has moved to", async () => {
    const { cells, open: [b] } = await pages("b");
    expect(await finish(b!.patch([style("title", "red")]))).toMatchObject({ ok: true });
    expect(await finish(b!.patch([style("title", "blue")]))).toMatchObject({ ok: true });
    const a = await openPage(cells, "a");
    const expectedRev = a.editor.state.doc.frames.hero!.rev;
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementationOnce(async (key, value, options) => {
      expect(await b!.byHand([move("title", "side")])).toMatchObject({ ok: true });
      return send(key, value, options);
    });
    const answer = await finish(a.patch([text("Stale")], expectedRev));
    expect(a.editor.state.doc.frames.hero!.rev).not.toBe(expectedRev);
    expect(answer).toMatchObject({ code: "conflict" });
  });

  it("checks the revision of a named artboard although the layer has left it", async () => {
    const { open: [a, b] } = await pages("a", "b");
    const before = a!.editor.state.doc.frames.hero!.rev;
    expect(await finish(b!.patch([move("title", "side")]))).toMatchObject({ ok: true });
    expect(await finish(a!.patch([text("Stale")], { hero: before }))).toMatchObject({ code: "conflict", details: { currentRev: { hero: expect.any(Number) } } });
  });

  it("keeps a new artboard of someone else where they have put it", async () => {
    const { cells, open: [a, b] } = await pages("a", "b");
    const send = a!.storage.set;
    let armed = true;
    vi.spyOn(a!.storage, "set").mockImplementation(async (key, value, options) => {
      if (key === INDEX && armed) {
        armed = false;
        expect(await b!.byHand([box("theirs", "page-1", 0)])).toMatchObject({ ok: true });
        expect(stored(cells, INDEX).pages[0].frameIds[0]).toBe("theirs");
      }
      return send(key, value, options);
    });
    const answer = await finish(a!.patch([box("ours", "page-1")]));
    expect(answer).toMatchObject({ ok: true });
    const { ours } = answer.value.ids;
    const { doc } = (await openPage(cells, "fresh")).editor.state;
    expect(doc.pages[0]!.frameIds).toEqual(["theirs", "hero", "side", ours]);
    // Both looked for a free place at the same moment. The later one moves on, and the answer names the revision of that.
    expect(doc.frames[ours]!.x).toBeGreaterThanOrEqual(doc.frames.theirs!.x + doc.frames.theirs!.width);
    expect([doc.frames[ours]!.rev, a!.editor.state.doc.frames[ours]!.rev]).toEqual([answer.value.rev[ours], answer.value.rev[ours]]);
  });

  it("shows the same everywhere when undo puts a layer back into a box that holds text by now", async () => {
    const cells = new MemoryCells();
    const [a, b] = [await openPage(cells, "a"), await openPage(cells, "b")];
    expect((await finish(a.patch([{ op: "insert", parentId: "hero", node: { id: "box", tag: "div", children: [{ id: "only", tag: "p", text: "Only" }] } }]))).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    const box = realId(Object.keys(a.editor.state.doc.nodes), "box");
    const only = realId(Object.keys(a.editor.state.doc.nodes), "only");
    a.editor.edit([{ op: "delete", nodeId: only }], "Delete");
    await vi.advanceTimersByTimeAsync(3000);
    expect((await finish(b.patch([{ op: "update_text", nodeId: "box", text: "Words of an agent" }]))).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    a.editor.undo();
    await vi.advanceTimersByTimeAsync(5000);
    const shown = [a, b, await openPage(cells, "fresh")].map(({ editor }) => editor.state.doc);
    for (const doc of shown) {
      expect(doc.nodes[box]!.text).toBeUndefined();
      expect(doc.nodes[box]!.children.map((id) => doc.nodes[id]!.text)).toEqual(["Words of an agent", "Only"]);
      expect(treeProblems(doc)).toEqual([]);
    }
  });

  it("does not let an old revision pass when another program has changed the record without counting it", async () => {
    const cells = new MemoryCells();
    const a = await openPage(cells, "a");
    const raw = memoryStorage(cells, "raw");
    const replace = async (from: string, to: string) => {
      const { value, rev } = (await raw.getWithRev(FRAME + "hero"))!;
      await finish(raw.set(FRAME + "hero", value.replace(from, to), { expectedRev: rev }));
    };
    const revs = [a.editor.state.doc.frames.hero!.rev];
    await replace('"Hello"', '"One"');
    await vi.advanceTimersByTimeAsync(3000);
    expect(a.editor.state.doc.nodes.title!.text).toBe("One");
    revs.push(a.editor.state.doc.frames.hero!.rev);
    await replace('"One"', '"Two"');
    expect(await finish(a.patch([text("Agent")], revs[1]))).toMatchObject({ ok: false, code: "conflict", details: { currentRev: { hero: expect.any(Number) } } });
    revs.push(a.editor.state.doc.frames.hero!.rev);
    expect(layersIn(cells, "hero").get("title").text).toBe("Two");
    expect(new Set(revs).size, "each of the three contents has a number of its own").toBe(3);
  });

  it("leaves every window with the revision from the answer when a component and its instances were stored one by one", async () => {
    const cells = new MemoryCells();
    const [a, b] = [await openPage(cells, "a", slow(40, 160), busyDoc), await openPage(cells, "b", slow(40, 160), busyDoc)];
    await vi.advanceTimersByTimeAsync(3000);
    const answer = await finish(a.patch([del("label")]));
    expect(answer.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    for (const { editor } of [a, b]) for (const [id, rev] of Object.entries(answer.value.rev)) expect([id, editor.state.doc.frames[id]!.rev]).toEqual([id, rev]);
    expect((await finish(a.patch([style("title", "#123456")], answer.value.rev))).ok).toBe(true);
  });

  it("leaves a person's own text in an instance that an agent moves to another artboard at the same moment", async () => {
    const cells = new MemoryCells();
    const a = await openPage(cells, "a", slow(40, 160), busyDoc);
    const b = await openPage(cells, "b", slow(40, 160), busyDoc);
    await vi.advanceTimersByTimeAsync(3000);
    const { nodes } = a.editor.state.doc;
    const instance = Object.values(nodes).find(({ instanceOf, parentId }) => instanceOf === "card" && parentId === "side")!.id;
    const label = nodes[instance]!.children[0]!;
    a.editor.edit([{ op: "update_text", nodeId: label, text: "Own words" }], "Person");
    void a.sync.flush();
    const answer = await finish(b.patch([{ op: "insert", parentId: "page-1", node: { id: "fresh", tag: "div" } }, move(instance, "fresh")]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await finish(b.patch([style("side", "#123456")]))).ok).toBe(true);
    expect((await finish(b.patch([style("third", "#123456")]))).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    for (const { editor } of [a, b, await openPage(cells, "later")]) {
      const { doc } = editor.state;
      expect([answer.ok, doc.nodes[label]?.text, doc.nodes[label]?.overrides]).toEqual([answer.ok, "Own words", ["name", "text"]]);
      expect(treeProblems(doc)).toEqual([]);
    }
  });

  it("is a conflict if someone has moved the layer away, also while the save that made the layer has no answer yet", async () => {
    const cells = new MemoryCells();
    let isSlow = false;
    const a = await openPage(cells, "a", (storage) => ({ ...storage, async set(key, value, options) {
      const reply = await storage.set(key, value, options);
      if (!isSlow) return reply;
      isSlow = false;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      throw new Error("storage_failed");
    } }));
    const b = await openPage(cells, "b");
    isSlow = true;
    a.editor.edit([{ op: "insert", parentId: "hero", node: { id: "fresh", tag: "div" } }, { op: "insert", parentId: "hero", node: { id: "other", tag: "div" } }], "Person");
    void a.sync.flush();
    await vi.advanceTimersByTimeAsync(300);
    const order = a.editor.state.doc.nodes.hero!.children;
    const call = a.patch([move("fresh", "hero", 0)]);
    expect(await finish(b.byHand([move("fresh", "side")]))).toEqual({ ok: true });
    const answer = await finish(call);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(order).toContain("fresh");
    expect([answer.code, answer.details?.id, answer.details?.fields]).toEqual(["conflict", "fresh", ["place"]]);
    for (const { editor } of [a, b, await openPage(cells, "later")]) expect(editor.state.doc.nodes.fresh!.parentId).toBe("side");
  });
});
