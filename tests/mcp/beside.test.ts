import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { apply, sampleDoc } from "../helpers.ts";
import { copiesIn, finish, layersIn, openPage, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A window that hears only of what other windows write, as with BroadcastChannel. */
const othersOnly = (storage: CanvasStorage): CanvasStorage => ({ ...storage, onChange: (callback) => storage.onChange((event) => void (event.source === "a" ? undefined : callback(event))) });

describe("an agent's change", () => {
  it("keeps a copied group whose layer has a number as its ID", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", undefined, () => apply(sampleDoc(), [{ op: "insert", parentId: "row", node: { id: "0", tag: "div" } }]));
    for (const parentId of ["side", "hero"]) {
      const answer = await finish(page.patch([{ op: "duplicate", nodeId: "row", parentId }]));
      expect(answer).toMatchObject({ ok: true, value: { artboards: { [parentId]: "stored" } } });
      const copy = layersIn(cells, parentId).get(answer.value.createdIds[0]);
      expect(copy?.children).toHaveLength(3);
    }
  });

  it("that takes a layer out of a list leaves the order that a person has just given it in a copy, with a notice", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a");
    const send = page.storage.set;
    vi.spyOn(page.storage, "set").mockImplementationOnce(async (...args) => {
      await wait(500);
      return send(...args);
    });
    const call = page.patch([{ op: "move", nodeId: "b", parentId: "hero", index: 0 }]);
    await tick(10);
    page.editor.edit([{ op: "move", nodeId: "b", parentId: "row", index: 0 }], "Person");
    expect(page.editor.state.doc.nodes.row!.children).toEqual(["b", "a"]);
    expect(await finish(call)).toMatchObject({ ok: true });
    await tick(5000);
    expect(layersIn(cells).get("row").children).toEqual(["a"]);
    expect(copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "row").children)).toEqual([["b", "a"]]);
    expect(page.editor.state.conflicts).toHaveLength(1);
  });

  it("that deletes a layer in two artboards, and is stored in one, gives an instance its own text back with undo", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", undefined, () => apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }]));
    const { nodes } = page.editor.state.doc;
    const nodeId = nodes[nodes.side!.children[0]!]!.children[0]!;
    await finish(page.byHand([{ op: "update_text", nodeId, text: "mine" }]));
    await tick(2000);
    const send = page.storage.set;
    let isFull = true;
    page.storage.set = async (key, ...rest) => {
      if (isFull && key === "canvas/frame/hero") throw new Error("quota_exceeded");
      return send(key, ...rest);
    };
    expect(await finish(page.patch([{ op: "delete", nodeId: "a" }]))).toMatchObject({ code: "partly_saved", details: { artboards: { side: "stored", hero: "refused" } } });
    isFull = false;
    page.editor.undo();
    await finish(page.sync.flush());
    await tick(2000);
    expect(layersIn(cells, "side").get(nodeId)).toMatchObject({ text: "mine", overrides: expect.arrayContaining(["text"]) });
  });

  it("that is stored in part while it moves a group does not take back the order that a person has given the group meanwhile", async () => {
    const cells = new MemoryCells();
    const late = (storage: CanvasStorage): CanvasStorage => ({ ...storage, onChange: (callback) => storage.onChange((event) => void setTimeout(() => callback(event), 1000)) });
    const [person, agent] = [await openPage(cells, "person", late), await openPage(cells, "agent")];
    const send = agent.storage.set;
    let isFirst = true;
    agent.storage.set = async (key, ...rest) => {
      if (isFirst && key === "canvas/frame/hero") {
        isFirst = false;
        // The group is stored in its new artboard already, and this window has not heard of that.
        person.editor.edit([{ op: "move", nodeId: "b", parentId: "row", index: 0 }], "Person");
        await person.sync.flush();
      }
      return send(key, ...rest);
    };
    await finish(agent.patch([{ op: "move", nodeId: "row", parentId: "side" }]));
    await finish(agent.patch([{ op: "update_text", nodeId: "title", text: "Agent" }]));
    await tick(5000);
    const fresh = await openPage(cells, "fresh");
    const orders = [fresh, person, agent].map(({ editor }) => editor.state.doc.nodes.row!.children);
    const copied = copiesIn(cells).map((key) => stored(cells, key).nodes.find((node: { id: string }) => node.id === "row")?.children);
    expect([orders[0], ...copied]).toContainEqual(["b", "a"]);
    expect(orders).toEqual([orders[0], orders[0], orders[0]]);
  });

  it("with many writes leaves room for what a person does in the same window", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", (storage) => ({ ...storage, writesPerMinute: 110, sharedWritesPerMinute: 240, saveDelayMs: 900 }));
    let last: unknown;
    for (let i = 0; i < 54; i += 1) {
      last = await finish(page.patch([{ op: "update_text", nodeId: "a", text: `V${i}` }, { op: "rename", nodeId: "side", name: `S${i}` }]));
      await tick(200);
    }
    expect(last).toMatchObject({ code: "not_saved", details: { reason: "rate_limited" } });
    page.editor.edit([{ op: "update_text", nodeId: "title", text: "Person" }], "Person");
    await tick(5000);
    expect(layersIn(cells).get("title").text).toBe("Person");
  });

  it("that deletes an artboard says where someone has put a link to it meanwhile, also if that was written before", async () => {
    const cells = new MemoryCells();
    const [a, b] = [await openPage(cells, "a"), await openPage(cells, "b")];
    const remove = a.storage.delete;
    a.storage.delete = async (...args) => {
      expect(await b.patch([{ op: "set_link", nodeId: "a", linkToArtboardId: "side" }])).toMatchObject({ ok: true });
      return remove(...args);
    };
    const answer = await finish(a.patch([{ op: "update_text", nodeId: "title", text: "Agent" }, { op: "delete", nodeId: "side" }]));
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored", side: "stored" }, warning: expect.stringContaining('"Hero"') } });
  });

  it("is called stored if it turns up before the answer, although the first look at the storage failed", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a");
    const [send, read] = [page.storage.set, page.storage.getWithRev];
    vi.spyOn(page.storage, "set").mockImplementationOnce(async (...args) => {
      await send(...args);
      vi.spyOn(page.storage, "getWithRev").mockImplementationOnce(async () => Promise.reject(new Error("storage_failed"))).mockImplementation(read);
      throw new Error("storage_failed");
    });
    expect(await finish(page.patch([{ op: "insert", parentId: "hero", node: { id: "once", tag: "div" } }]))).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
  });

  it("with a layer that is none, one that is not allowed, or the ID of a page is answered as on main", async () => {
    const page = await openPage(new MemoryCells(), "a");
    const insert = (node: unknown, parentId = "hero") => finish(page.patch([{ op: "insert", parentId, node } as never]));
    expect(await insert({ id: "box1", tag: "div", children: [null] })).toMatchObject({ ok: true });
    const answer = await insert({ id: "box2", tag: "div", children: [{ id: "bad", tag: "script" }] });
    expect(Object.keys(answer.value.ids)).toEqual(["box2"]);
    expect(await insert({ id: "page-1", tag: "div" }, "page-1")).toMatchObject({ code: "id_in_use" });
  });
});

describe("reading after an answer that was not sure", () => {
  const ops = [{ op: "insert", parentId: "hero", node: { id: "once", tag: "div" } }] as const;

  it("waits for what is still on its way and shows it", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", othersOnly);
    const send = page.storage.set;
    vi.spyOn(page.storage, "set").mockImplementationOnce(async (...args) => {
      const reply = await send(...args);
      await wait(12_000);
      return reply;
    });
    const answer = await finish(page.patch(ops));
    expect(answer.code).toBe("unconfirmed");
    const id = answer.details.ids.once;
    expect(layersIn(cells).has(id)).toBe(true);
    const read = await finish(page.call("read_layers", { id }));
    expect(read).toMatchObject({ ok: true, value: { layer: { id } } });
    expect(read.value.warning).toBeUndefined();
  });

  it.each([["arrives later", 600], ["takes 17 seconds", 17_000]])("does not take a comment for missing whose write %s", async (_how, ms) => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", othersOnly);
    const send = page.storage.set;
    vi.spyOn(page.storage, "set").mockImplementationOnce(async (...args) => {
      if (ms > 15_000) {
        await wait(ms);
        return send(...args);
      }
      setTimeout(() => void send(...args), ms);
      throw new Error("storage_timeout");
    });
    const add = () => finish(page.call("comments", { action: "add", id: "title", body: "Review" }));
    expect(await add()).toMatchObject({ code: "unconfirmed" });
    await tick(1000);
    const read = (await finish(page.call("comments"))).value;
    expect(read.comments.length === 1 || Boolean(read.warning), "it is there, or the answer says that it can still come").toBe(true);
    await tick(20_000);
    expect((await finish(page.call("comments"))).value.comments).toHaveLength(1);
    expect([...cells.cells.keys()].filter((key) => key.startsWith("canvas/comment/"))).toHaveLength(1);
  });

  it("says that it cannot tell as long as the storage gives no answer", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", othersOnly);
    vi.spyOn(page.storage, "set").mockImplementationOnce(() => new Promise(() => {}));
    const answer = await finish(page.patch(ops));
    expect(answer.code).toBe("unconfirmed");
    expect(await finish(page.call("read_layers", { id: answer.details.ids.once }))).toMatchObject({ code: "not_found", message: expect.stringContaining("can still have been saved"), details: { unconfirmed: ["hero"] } });
    expect(await finish(page.call("read_layers", { id: "hero" }))).toMatchObject({ ok: true, value: { warning: expect.stringContaining("has not confirmed"), unconfirmed: ["hero"] } });
    // Once it is clear that it did not arrive, nothing is said any more.
    await tick(90_000);
    expect((await finish(page.call("read_layers", { id: "hero" }))).value.warning).toBeUndefined();
  });
});
