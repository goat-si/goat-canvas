import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import { copiesIn, finish, layersIn, openPage, slow, stored, typeInto } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const text = (nodeId: string, value: string): LayerPatchOp => ({ op: "update_text", nodeId, text: value });
const rest = (ms = 20_000) => vi.advanceTimersByTimeAsync(ms);

describe.each([["normal", 0, 4], ["slow", 200, 900]] as const)("a person types in one window, an agent works in another, %s saves", (_name, min, max) => {
  const open = async () => {
    const cells = new MemoryCells();
    return { cells, mine: await openPage(cells, "mine", slow(min, max)), other: await openPage(cells, "other", slow(min, max)) };
  };

  it("keeps the person's words in the document, and the agent's value one undo away", async () => {
    const { cells, mine, other } = await open();
    for (let round = 0; round < 10; round += 1) {
      const typing = typeInto(mine, "title");
      typing.write(`Person ${round}`);
      const answer = await finish(other.patch([text("title", `Agent ${round}`)]));
      expect(answer).toMatchObject({ ok: true });
      await rest();
      // The change has arrived, and the words are still open.
      expect(mine.editor.state.doc.nodes.title!.text).toBe(`Agent ${round}`);
      expect(mine.editor.typedLayer()).toBe("title");
      typing.finish();
      await rest();
      for (const { editor } of [mine, other]) expect(editor.state.doc.nodes.title!.text).toBe(`Person ${round}`);
      expect(layersIn(cells).get("title").text).toBe(`Person ${round}`);
      // The agent is told that the artboard is not the one it has read any more.
      const late = await finish(other.patch([text("title", "Again")], answer.value.rev.hero));
      expect(late).toMatchObject({ ok: false, code: "conflict", details: { currentRev: { hero: other.editor.state.doc.frames.hero!.rev } } });
      mine.editor.undo();
      expect(mine.editor.state.doc.nodes.title!.text).toBe(`Agent ${round}`);
      mine.editor.redo();
      await rest();
    }
    expect(copiesIn(cells)).toEqual([]);
    expect(mine.editor.state.conflicts).toEqual([]);
  });

  it("does the same when the words were finished, but not stored before the agent's value", async () => {
    const { cells, mine, other } = await open();
    for (let round = 0; round < 10; round += 1) {
      const answer = other.patch([text("title", `Agent ${round}`)]);
      const typing = typeInto(mine, "title");
      typing.write(`Person ${round}`);
      typing.finish();
      const { ok, code } = await finish(answer);
      await rest();
      if (!ok) expect(code).toBe("conflict");
      for (const { editor } of [mine, other]) expect(editor.state.doc.nodes.title!.text).toBe(`Person ${round}`);
      mine.editor.undo();
      expect(mine.editor.state.doc.nodes.title!.text).toBe(ok ? `Agent ${round}` : round ? `Person ${round - 1}` : "Hello");
      mine.editor.redo();
      await rest();
    }
    expect(copiesIn(cells)).toEqual([]);
  });

  it.each<[string, LayerPatchOp[]]>([
    ["layer", [{ op: "delete", nodeId: "a" }]], ["group", [{ op: "delete", nodeId: "row" }]], ["artboard", [{ op: "delete", nodeId: "hero" }]],
  ])("leaves the editor open when the %s is deleted, and keeps the finished words in one copy", async (what, ops) => {
    const { cells, mine, other } = await open();
    const typing = typeInto(mine, "a");
    typing.write("Half a wo");
    expect(await finish(other.patch(ops))).toMatchObject({ ok: true });
    await rest();
    expect(layersIn(cells).has("a")).toBe(false);
    expect(mine.editor.state.doc.nodes.a).toBeDefined();
    typing.write("Half a word");
    // Other artboards are not held up, neither for the agent in this window nor for the news.
    expect(await finish(mine.patch([{ op: "insert", parentId: "side", node: { id: "beside", tag: "div" } }]))).toMatchObject({ ok: true });
    // An agent in this window works on what is stored, also while the screen is behind.
    expect(await finish(mine.patch([{ op: "insert", parentId: "hero", node: { id: "here", tag: "div" } }]))).toMatchObject(what === "artboard" ? { ok: false, code: "conflict" } : { ok: true });
    await finish(other.patch([text("side", "News")]));
    typing.finish();
    await rest();
    expect(copiesIn(cells)).toHaveLength(1);
    expect(stored(cells, copiesIn(cells)[0]!).nodes.find((node: any) => node.id === "a").text).toBe("Half a word");
    expect(mine.editor.state.conflicts.map(({ copyKey }) => copyKey)).toEqual(copiesIn(cells));
    expect(other.editor.state.conflicts).toEqual([]);
    for (const { editor } of [mine, other]) {
      expect(editor.state.doc.nodes.a).toBeUndefined();
      expect(editor.state.status).toEqual({ state: "saved" });
    }
  });

  it("lets the layer go without a copy when nothing was typed", async () => {
    const { cells, mine, other } = await open();
    const typing = typeInto(mine, "a");
    await finish(other.patch([{ op: "delete", nodeId: "a" }]));
    await rest();
    expect(mine.editor.state.doc.nodes.a).toBeDefined();
    typing.finish();
    await rest();
    expect([mine.editor.state.doc.nodes.a, copiesIn(cells)]).toEqual([undefined, []]);
  });

  it.each<[string, LayerPatchOp[], string]>([
    ["another artboard", [{ op: "move", nodeId: "row", parentId: "side" }], "side"], ["another group", [{ op: "insert", parentId: "hero", node: { id: "box", tag: "div" } }, { op: "move", nodeId: "a", parentId: "box" }], "hero"],
    ["another page", [{ op: "move", nodeId: "hero", parentId: "page-2" }], "hero"],
  ])("waits with a move of the layer to %s, and then puts the words there", async (_what, ops, home) => {
    const { cells, mine, other } = await open();
    other.editor.addPage();
    const page = other.editor.state.pageId;
    await rest();
    const typing = typeInto(mine, "a");
    typing.write("My words");
    const moved = ops.map((op) => ("parentId" in op && op.parentId === "page-2" ? { ...op, parentId: page } : op));
    expect(await finish(other.patch([...moved, text("a", "Agent")]))).toMatchObject({ ok: true });
    await rest();
    expect(mine.editor.state.doc.nodes.a!.parentId).toBe("row");
    typing.finish();
    await rest();
    expect(layersIn(cells, home).get("a").text).toBe("My words");
    for (const { editor } of [mine, other]) expect(editor.state.doc.nodes).toMatchObject({ a: { text: "My words", parentId: layersIn(cells, home).get("a").parentId } });
    expect(copiesIn(cells)).toEqual([]);
  });

  it("says that an earlier edit is not saved while it has to wait, and saves it afterwards", async () => {
    const { cells, mine, other } = await open();
    const typing = typeInto(mine, "a");
    await finish(other.patch([{ op: "delete", nodeId: "a" }]));
    mine.editor.edit([text("title", "Earlier")], "Edit text");
    await rest();
    expect(mine.editor.state.status.state).toBe("unsaved");
    typing.finish();
    await rest();
    expect(mine.editor.state.status).toEqual({ state: "saved" });
    expect(layersIn(cells).get("title").text).toBe("Earlier");
    expect([mine.editor.state.doc.nodes.a, copiesIn(cells)]).toEqual([undefined, []]);
  });
});

it("keeps the words in a copy if another person has finished other words in the same layer meanwhile", async () => {
  const cells = new MemoryCells();
  const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
  const [mine, theirs] = [typeInto(one, "title"), typeInto(two, "title")];
  mine.write("From one");
  theirs.write("From two");
  theirs.finish();
  await finish(two.sync.flush());
  await vi.advanceTimersByTimeAsync(1000);
  mine.finish();
  await vi.advanceTimersByTimeAsync(5000);
  for (const { editor } of [one, two, await openPage(cells, "fresh")]) expect(editor.state.doc.nodes.title!.text).toBe("From two");
  expect(copiesIn(cells)).toHaveLength(1);
  expect(stored(cells, copiesIn(cells)[0]!).nodes.find((node: any) => node.id === "title").text).toBe("From one");
  expect([one, two].map(({ editor }) => editor.state.conflicts.length)).toEqual([1, 0]);
});

it("puts the words of an open text editor over the ones of an agent when the page is hidden, and Escape leads back to the agent's", async () => {
  const cells = new MemoryCells();
  const [mine, theirs] = [await openPage(cells, "mine"), await openPage(cells, "theirs")];
  const open = typeInto(mine, "title");
  open.write("Mine");
  expect((await finish(theirs.patch([text("title", "Agent")]))).ok).toBe(true);
  await vi.advanceTimersByTimeAsync(3000);
  mine.editor.openText!.store(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect([layersIn(cells).get("title").text, copiesIn(cells)]).toEqual(["Mine", []]);
  open.escape();
  await vi.advanceTimersByTimeAsync(5000);
  expect([layersIn(cells).get("title").text, copiesIn(cells)]).toEqual(["Agent", []]);
});

it("does not let an agent in the same window take the layer away in which the person types", async () => {
  const cells = new MemoryCells();
  const page = await openPage(cells, "one");
  const typing = typeInto(page, "a");
  for (const op of [{ op: "delete", nodeId: "a" }, { op: "delete", nodeId: "row" }, { op: "move", nodeId: "a", parentId: "side" }, { op: "move", nodeId: "row", parentId: "side" }]) {
    expect(await finish(page.patch([op]))).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("typing") });
  }
  // The order around the layer and a lock are no reason to stop.
  expect(await finish(page.patch([{ op: "move", nodeId: "b", parentId: "row", index: 0 }, { op: "toggle", nodeId: "a", locked: true }]))).toMatchObject({ ok: true });
  typing.write("Words");
  typing.finish();
  await rest();
  expect(layersIn(cells).get("a")).toMatchObject({ text: "Words", locked: true });
});
