import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCells } from "../../src/storage/memory.ts";
import { copiesIn, finish, layersIn, openPage, realId, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const FRAME = "canvas/frame/";
const tick = (ms = 1500) => vi.advanceTimersByTimeAsync(ms);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const box = (id: string, parentId: string) => ({ op: "insert", parentId, node: { id, tag: "div" } });
const text = (nodeId: string, value: string) => ({ op: "update_text" as const, nodeId, text: value });
const del = (nodeId: string) => ({ op: "delete", nodeId });
const move = { op: "move", nodeId: "title", parentId: "side" };
const link = (linkToArtboardId: string) => ({ op: "set_link", nodeId: "title", linkToArtboardId });
const pair = async () => {
  const cells = new MemoryCells();
  const [a, b] = [await openPage(cells, "a"), await openPage(cells, "b")];
  const undo = async () => {
    a.editor.undo();
    await finish(a.sync.flush());
    await tick();
  };
  return { cells, a, b, undo };
};

describe("when the reply to a write is lost and someone builds on it at once", () => {
  it("joins what the person in this window has done with that, and overwrites nothing", async () => {
    const { cells, a, b } = await pair();
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementationOnce(async (key, value, options) => {
      await send(key, value, options);
      expect(await b.byHand([text("b", "Peer")])).toEqual({ ok: true });
      b.sync.stop();
      a.editor.edit([text("a", "Person")], "Person");
      throw new Error("storage_failed");
    });
    expect(await finish(a.patch([text("title", "Agent")]))).toMatchObject({ ok: true });
    await tick(20_000);
    expect(["title", "a", "b"].map((id) => layersIn(cells).get(id).text)).toEqual(["Agent", "Person", "Peer"]);
    expect(copiesIn(cells)).toEqual([]);
  });

  it("is a conflict if the person takes back what the agent could see, also if this window did not know yet that it was stored", async () => {
    const { cells, a } = await pair();
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementationOnce(async (key, value, options) => {
      await send(key, value, options);
      throw new Error("storage_failed");
    });
    a.editor.edit([text("title", "Person")], "Person");
    await finish(a.sync.flush());
    // The second call waits for the first one, and meanwhile the person goes back.
    const calls = [a.patch([text("b", "Agent")]), a.patch([text("title", "Agent")])];
    a.editor.undo();
    expect((await finish(Promise.all(calls))).map(({ ok, code }) => code ?? ok)).toEqual([true, "conflict"]);
    await tick(20_000);
    expect(["title", "b"].map((id) => layersIn(cells).get(id).text)).toEqual(["Hello", "Agent"]);
  });

  it("leaves a new artboard alone that someone works in, also if its place on the page is taken", async () => {
    const { cells, a, b } = await pair();
    const send = a.storage.set;
    let isFirst = true;
    vi.spyOn(a.storage, "set").mockImplementation(async (key, value, options) => {
      const result = await send(key, value, options);
      if (key.startsWith(FRAME + "new") && isFirst) {
        isFirst = false;
        expect(await b.byHand([box("other", "page-1"), text(key.slice(FRAME.length), "Peer")])).toEqual({ ok: true });
        b.sync.stop();
        throw new Error("storage_failed");
      }
      return result;
    });
    const answer = await finish(a.patch([box("new", "page-1")]));
    await tick(20_000);
    const id = answer.value?.createdIds[0] ?? answer.details?.ids.new;
    expect(layersIn(cells, id).get(id).text).toBe("Peer");
  });

  it("knows its own deletion although it has last heard of a write of someone else", async () => {
    const { cells, a, b, undo } = await pair();
    expect(await finish(b.byHand([text("side", "Before")]))).toEqual({ ok: true });
    await tick();
    const remove = a.storage.delete;
    const heard = [...cells.listeners];
    vi.spyOn(a.storage, "delete").mockImplementationOnce(async (key, options) => {
      // The notice of the deletion comes late.
      cells.listeners.clear();
      await remove(key, options);
      for (const listener of heard) cells.listeners.add(listener);
      throw new Error("storage_failed");
    });
    expect(await finish(a.patch([del("side")]))).toMatchObject({ ok: true, value: { artboards: { side: "stored" } } });
    await undo();
    expect(stored(cells, FRAME + "side")).not.toBeNull();
  });

  it("does not take the deletion of someone else for its own", async () => {
    const { cells, a, b, undo } = await pair();
    vi.spyOn(a.storage, "delete").mockImplementationOnce(async () => {
      expect(await b.byHand([del("side")])).toEqual({ ok: true });
      throw new Error("storage_failed");
    });
    expect(await finish(a.patch([del("side")], a.editor.state.doc.frames.side!.rev))).toMatchObject({ ok: false, code: "conflict" });
    await tick(3000);
    await undo();
    expect(stored(cells, FRAME + "side")).toBeNull();
  });
});

describe("undo of an agent's new artboard", () => {
  it.each(["size", "link"])("is skipped once someone else has changed something about it: %s", async (kind) => {
    const { cells, a, b, undo } = await pair();
    const id = (await finish(a.patch([box("new", "page-1")]))).value.createdIds[0];
    await tick();
    expect(await finish(b.byHand([kind === "size" ? { op: "update_style", nodeId: id, styles: { width: 815 } } : link(id)]))).toEqual({ ok: true });
    await tick();
    await undo();
    expect(stored(cells, FRAME + id)).not.toBeNull();
    const { doc } = a.editor.state;
    expect(kind === "size" ? doc.frames[id]!.width : doc.nodes.title!.linkToArtboardId).toBe(kind === "size" ? 815 : id);
  });

  it("works as long as nobody has changed it", async () => {
    const { cells, a, undo } = await pair();
    const id = (await finish(a.patch([box("new", "page-1")]))).value.createdIds[0];
    await tick();
    await undo();
    expect(stored(cells, FRAME + id)).toBeNull();
  });
});

it("does not accept a revision that a window has only shown, when it was read before another change", async () => {
  const { cells, a, b } = await pair();
  expect(await finish(a.patch([move, text("a", "one")]))).toMatchObject({ ok: true });
  await tick();
  const read = await finish(b.call("read_layers", { id: "a" }));
  expect(read.value.layer.text).toBe("one");
  b.sync.stop();
  expect(await finish(a.patch([text("a", "two")]))).toMatchObject({ ok: true });
  await tick();
  const fresh = await openPage(cells, "fresh");
  expect(await finish(fresh.patch([text("a", "stale")], read.value.rev))).toMatchObject({ ok: false, code: "conflict" });
  expect(layersIn(cells).get("a").text).toBe("two");
});

it("does not show a new artboard again that someone has deleted before this window could show it", async () => {
  const { cells, a, b } = await pair();
  const send = a.storage.set;
  vi.spyOn(a.storage, "set").mockImplementationOnce(async (key, value, options) => {
    const result = await send(key, value, options);
    await wait(500);
    expect(await b.byHand([del(key.slice(FRAME.length))])).toEqual({ ok: true });
    await wait(500);
    return result;
  });
  const { value } = await finish(a.patch([box("new", "page-1")]));
  await tick(5000);
  const [id] = value.createdIds;
  expect(stored(cells, FRAME + id)).toBeNull();
  for (const { editor } of [a, b]) expect(editor.state.doc.frames[id]).toBeUndefined();
});

it.each(["link", "instance"])("names the artboard in which someone has put a %s to what is being deleted", async (kind) => {
  const { cells, a, b } = await pair();
  if (kind === "link") {
    const remove = a.storage.delete;
    vi.spyOn(a.storage, "delete").mockImplementationOnce(async (key, options) => {
      expect(await b.byHand([link("side")])).toEqual({ ok: true });
      return remove(key, options);
    });
  } else {
    await finish(a.byHand([{ op: "create_component", nodeId: "row" }]));
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementationOnce(async (key, value, options) => {
      expect(await b.byHand([{ op: "instantiate_component", nodeId: "row", parentId: "side" }])).toEqual({ ok: true });
      return send(key, value, options);
    });
  }
  const answer = await finish(a.patch([del(kind === "link" ? "side" : "row")]));
  expect(answer).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: kind === "link" ? { side: "stored", hero: "conflict" } : { hero: "stored", side: "conflict" } } });
  expect(cells.cells.size).toBeGreaterThan(0);
});

it("saves the person's work in another artboard while reading back the agent's takes long", async () => {
  const { cells, a } = await pair();
  const read = a.storage.getWithRev;
  vi.spyOn(a.storage, "getWithRev").mockImplementation(async (key) => {
    if (key === FRAME + "hero") await wait(13_000);
    return read(key);
  });
  void a.patch([text("title", "Agent")]);
  await tick(200);
  expect(layersIn(cells).get("title").text).toBe("Agent");
  a.editor.edit([text("side", "Person")], "Person");
  await tick(3000);
  expect(layersIn(cells, "side").get("side").text).toBe("Person");
});

it("gives a layer an ID of its own that takes the place of one deleted by the same call", async () => {
  const { a } = await pair();
  const { value } = await finish(a.call("patch_layers", { ops: [del("title"), box("title", "side"), text("title", "New")] }));
  expect(value.ids.title).toMatch(/^title-[0-9a-z]{12}$/);
  expect(a.editor.state.doc.nodes[realId([value.ids.title], "title")]).toMatchObject({ parentId: "side", text: "New" });
  expect(a.editor.state.doc.nodes.title).toBeUndefined();
});

