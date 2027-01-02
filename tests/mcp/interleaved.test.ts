import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addComment } from "../../src/core/comments.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { sampleDoc } from "../helpers.ts";
import { ATTEMPTS } from "../../src/storage/agentWrite.ts";
import { type Answer, copiesIn, finish, layersIn, openPage, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const FRAME = "canvas/frame/";
const box = (id: string, parentId = "hero", name = id) => ({ op: "insert", parentId, node: { id, tag: "div", name } });
const text = (value: string, nodeId = "title") => ({ op: "update_text", nodeId, text: value });
const remove = (nodeId: string) => ({ op: "delete", nodeId });
const rest = (ms = 1000) => vi.advanceTimersByTimeAsync(ms);

describe("a change in two artboards, when someone else stores the second one in between", () => {
  /** Agent A writes `hero` and then `side`. Right before the second write, agent B stores `other`. */
  async function race(second: unknown, other: unknown, refuseThird = false) {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    await finish(b.patch([box("child", "side")]));
    let armed = true;
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (armed && key === `${FRAME}side`) {
        armed = false;
        expect((await b.byHand([other])).ok).toBe(true);
      }
      if (key.startsWith(`${FRAME}third-`)) throw new Error("quota_exceeded");
      return storage.set(key, value, options);
    } }));
    const answer = await finish(a.patch([box("first"), second, ...(refuseThird ? [box("third", "page-1")] : [])]));
    await rest();
    return { a, b, cells, answer, side: layersIn(cells, "side") };
  }

  it("keeps the other agent's stored insert when a later write is refused", async () => {
    const { answer, side, cells } = await race(box("second", "side"), box("theirs", "side"), true);
    expect([answer.code, side.has("theirs"), side.has("second"), layersIn(cells).has("first")]).toEqual(["partly_saved", true, true, true]);
    expect(answer.details.artboards).toMatchObject({ hero: "stored", side: "stored" });
  });

  it("is a conflict when it would delete a layer that was edited in between", async () => {
    const { answer, cells, side } = await race(remove("child"), text("keep", "child"));
    expect([answer.code, layersIn(cells).has("first"), side.get("child")?.text]).toEqual(["partly_saved", true, "keep"]);
    expect(answer.details.artboards).toEqual({ hero: "stored", side: "conflict" });
  });

  it("has an ID of its own, also when its name was taken in between", async () => {
    const { answer, side } = await race(box("x", "side", "A"), box("x", "side", "B"));
    expect([answer.ok, side.get("x").name, side.get(answer.value.ids.x).name]).toEqual([true, "B", "A"]);
  });

  it("answers with the revision that is stored and shown", async () => {
    const { answer, cells, a } = await race(box("second", "side"), text("keep", "child"));
    expect(answer.ok).toBe(true);
    expect([stored(cells, `${FRAME}side`).frame.rev, a.editor.state.doc.frames.side!.rev]).toEqual([answer.value.rev.side, answer.value.rev.side]);
  });

  it("undoes only its own part, also if both set the same value", async () => {
    const { a, cells } = await race(text("B", "child"), text("B", "child"));
    a.editor.undo();
    await rest();
    expect([layersIn(cells).has("first"), layersIn(cells, "side").get("child")?.text]).toEqual([false, "B"]);
  });
});

describe("an answer never claims more than the storage holds", () => {
  /** Page A never hears of a change by itself. */
  async function stale() {
    const cells = new MemoryCells();
    const a = await openPage(cells, "a", (storage) => ({ ...storage, onChange: () => () => {} }));
    return { cells, a, b: await openPage(cells, "b") };
  }

  it("looks at the storage also when nothing has to be changed", async () => {
    const { a, b } = await stale();
    const { rev } = a.editor.state.doc.frames.hero!;
    await finish(b.patch([text("Changed")]));
    expect((await finish(a.patch([text("Hello")], rev))).code).toBe("conflict");
  });

  it("is not_saved when only the person's unsaved edit holds the value", async () => {
    const { a, cells } = await stale();
    a.editor.edit([{ op: "update_text", nodeId: "title", text: "Mine" }], "Person");
    vi.spyOn(a.storage, "set").mockRejectedValue(new Error("quota_exceeded"));
    const answer = await finish(a.patch([text("Mine")]));
    expect([answer.code, layersIn(cells).get("title").text]).toEqual(["not_saved", "Hello"]);
  });

  it("does not link to an artboard that is gone", async () => {
    const { a, b, cells } = await stale();
    await finish(b.patch([remove("side")]));
    const answer = await finish(a.patch([{ op: "set_link", nodeId: "title", linkToArtboardId: "side" }]));
    expect([answer.code, layersIn(cells).get("title").linkToArtboardId]).toEqual(["conflict", undefined]);
  });

  it("does not resolve a thread that was reopened elsewhere without storing it", async () => {
    const cells = new MemoryCells();
    const start = addComment(sampleDoc(), { pageId: "page-1", nodeId: "title" }, "JUN", "First", 1);
    const { id } = start.comment;
    const b = await openPage(cells, "b", undefined, () => ({ ...start.doc, comments: { [id]: { ...start.comment, resolved: true } } }));
    const a = await openPage(cells, "a", (storage) => ({ ...storage, onChange: () => () => {} }));
    await finish(b.call("comments", { action: "reopen", commentId: id }));
    const answer = await finish(a.call("comments", { action: "resolve", commentId: id }));
    expect(stored(cells, `canvas/comment/${id}`).comment.resolved).toBe(answer.ok);
  });

  it("leaves the page order alone when the artboard cannot be deleted", async () => {
    const cells = new MemoryCells();
    const a = await openPage(cells, "a");
    await finish(a.patch([box("third", "page-1")]));
    vi.spyOn(a.storage, "delete").mockRejectedValue(new Error("quota_exceeded"));
    const answer = await finish(a.patch([{ op: "move", nodeId: "side", parentId: "page-1", index: 0 }, remove("third")]));
    const fresh = await openPage(cells, "fresh");
    expect([answer.code, fresh.editor.state.doc.pages[0]?.frameIds]).toEqual(["not_saved", ["hero", "side", expect.stringMatching(/^third-/)]]);
  });
});

describe("an agent and others at the same moment", () => {
  it("keeps the person's words when someone builds on the agent's write at once", async () => {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    let armed = true;
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (armed && key === `${FRAME}hero`) {
        armed = false;
        a.editor.edit([{ op: "update_text", nodeId: "title", text: "Mine" }], "Person");
        expect((await b.byHand([box("more")])).ok).toBe(true);
      }
      return result;
    } }));
    const answer = await finish(a.patch([text("Agent")]));
    await rest();
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
    expect([layersIn(cells).get("title").text, layersIn(cells).has("more"), copiesIn(cells).length]).toEqual(["Mine", true, 0]);
  });

  it("does not show a second call what the first one has not stored completely", async () => {
    const cells = new MemoryCells();
    let second: Promise<Answer> | undefined;
    const a = await openPage(cells, "a");
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementation((key, value, options) => {
      if (key === `${FRAME}side`) second = a.patch([text("second")]);
      return send(key, value, options);
    });
    const first = await finish(a.patch([text("first"), box("other", "side")]));
    expect([first.ok, (await finish(second!)).code, layersIn(cells).get("title").text]).toEqual([true, "conflict", "first"]);
  });

  it("keeps every reply when two arrive in an almost full thread", async () => {
    const { doc, comment } = addComment(sampleDoc(), { nodeId: "title", pageId: "page-1" }, "A", "Hello", 1);
    const { id } = comment;
    const cells = new MemoryCells();
    const messages = Array.from({ length: 499 }, (_, i) => ({ ...comment.messages[0]!, id: `m${i}` }));
    const a = await openPage(cells, "a", undefined, () => ({ ...doc, comments: { [id]: { ...comment, messages } } }));
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementationOnce((key, value, options) => {
      a.editor.reply(id, "Me", "Mine");
      return send(key, value, options);
    });
    expect(await finish(a.call("comments", { action: "reply", commentId: id, body: "Agent" }))).toMatchObject({ ok: true });
    await rest();
    const fresh = await openPage(cells, "fresh");
    const bodies = fresh.editor.state.doc.comments[id]!.messages.map(({ body }) => body);
    expect([bodies.length, bodies.includes("Mine"), bodies.includes("Agent")]).toEqual([501, true, true]);
  });

  it.each([["hero", "conflict", false], ["side", "partly_saved", true]] as const)("gives up after a fixed number of tries, and names the revision on screen: %s", async (id, code, first) => {
    const cells = new MemoryCells();
    const b = await openPage(cells, "b");
    let writes = 0;
    const a = await openPage(cells, "a", (storage: CanvasStorage) => ({ ...storage, set: async (key, value, options) => {
      if (key === FRAME + id && (writes += 1) <= ATTEMPTS + 2) await b.byHand([box(`other${writes}`, id)]);
      return storage.set(key, value, options);
    } }));
    const answer = await finish(a.patch([box("first"), ...(id === "side" ? [box("second", "side")] : [])]));
    expect([answer.code, writes, answer.details?.currentRev[id]]).toEqual([code, ATTEMPTS, a.editor.state.doc.frames[id]!.rev]);
    expect([layersIn(cells).has("first"), layersIn(cells, "side").has("second")]).toEqual([first, false]);
  });
});
