import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { copiesIn, finish, layersIn, openPage, shownIn, slow } from "../page.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const SEEDS = Number(process.env.UNDO_SEEDS ?? 100);
const FIRST = Number(process.env.UNDO_FIRST ?? 1);
const text = (value: string) => ({ op: "update_text", nodeId: "title", text: value }) as const;

it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("undo leads through the person's own steps to what an agent has set last (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const cells = new MemoryCells();
  const [mine, other] = [await openPage(cells, "mine"), await openPage(cells, "other")];
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const shown = () => mine.editor.state.doc.nodes.title!.text!;
  const isSaved = () => mine.editor.state.status.state === "saved";
  const log: string[] = [];
  /** What undo has to show, the last one first: an agent's text and the person's own ones that came on top of it. */
  let chain = ["Hello"];
  /** The person's texts that are not stored yet. */
  let open: string[] = [];
  let copies = 0;
  for (let i = 0; i < 12; i += 1) {
    const kind = random(3);
    if (kind === 0) {
      mine.editor.edit([text(`mine ${i}`)], "Text");
      // A new order is not joined. Then everything that is open goes into a copy, and the steps stay in the history.
      if (random(4) === 0) mine.editor.edit([{ op: "move", nodeId: "b", parentId: "row", index: mine.editor.state.doc.nodes.row!.children[0] === "a" ? 0 : 1 }], "Order");
      chain.push(`mine ${i}`);
      open.push(`mine ${i}`);
      log.push(`mine ${i}`);
    } else if (kind === 1) {
      // Several of them in a row, and the person's save can come between two.
      for (let n = random(3); n >= 0; n -= 1) {
        const words = `agent ${i}${"x".repeat(n)}`;
        // What is open when the agent's text arrives in the storage goes on top of it.
        const listen = ({ key }: { key: string }) => {
          if (key === "canvas/frame/hero" && layersIn(cells).get("title").text === words && isSaved()) open = [];
        };
        cells.listeners.add(listen);
        expect((await finish(other.patch([text(words)]))).ok).toBe(true);
        cells.listeners.delete(listen);
        chain = [words, ...open];
        log.push(words);
        await tick(random(100));
        if (copiesIn(cells).length === copies) continue;
        copies = copiesIn(cells).length;
        [chain, open] = [[shown()], []];
      }
      await tick(random(400));
    } else {
      await finish(mine.sync.flush());
      log.push("save");
    }
    if (isSaved()) open = [];
  }
  await finish(mine.sync.flush());
  await tick(3000);
  if (chain.length === 1) return;
  const seen = [shown()];
  for (let i = 0; i < 20; i += 1) {
    mine.editor.undo();
    if (shown() !== seen.at(-1)) seen.push(shown());
  }
  expect(seen.slice(0, chain.length), log.join(", ")).toEqual([...chain].reverse());
});

/**
 * The storage loses replies and takes up to 14 seconds for one, so an agent is often answered while its window still looks something up. The
 * person can undo from the moment in which they see the change.
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("undo takes back what an agent has just done and nothing of the person (seed %i)", async (seed) => {
  const random = generator(seed * 15_485_863);
  const cells = new MemoryCells();
  let isRough = false;
  const faulty = (storage: CanvasStorage): CanvasStorage => {
    const near = slow(5, 120, () => random(1000) / 1000)(storage);
    const fault = async (share: number) => {
      if (isRough && random(5) === 0) await new Promise((resolve) => setTimeout(resolve, random(14_000)));
      if (isRough && random(share) === 0) throw new Error("storage_timeout");
    };
    return {
      ...near,
      set: async (key, value, options) => near.set(key, value, options).then(async (result) => (await fault(3), result)),
      getWithRev: async (key) => (await fault(4), near.getWithRev(key)),
    };
  };
  const page = await openPage(cells, "one", faulty);
  const other = await openPage(cells, "two");
  const { editor } = page;
  const part = ({ text: words, styles }: any) => [words, styles.color];
  const look = () => ["title", "side", "b"].map((id) => part(shownIn(page).get(id)));
  const log: string[] = [];
  const story = () => log.join("; ");
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  expect((await finish(other.call("patch_tokens", { ops: [{ op: "upsert", name: "color-one", value: "#111111" }, { op: "upsert", name: "color-two", value: "#222222" }] }))).ok).toBe(true);
  await tick(2000);
  for (let round = 0; round < 6; round += 1) {
    editor.edit([{ op: "update_text", nodeId: "b", text: "person " + round }], "Person");
    await finish(page.sync.flush());
    const before = look();
    const isText = random(3) === 0;
    // In one artboard or in two, and the second one can come to the screen later.
    const places = random(2) === 0 ? [0] : [0, 1];
    const wanted = places.map((i) => (isText ? "agent " + round : before[i]![1] === "$color-one" ? "$color-two" : "$color-one"));
    const ops = places.map((i) => ({ nodeId: ["title", "side"][i]!, ...(isText ? { op: "update_text", text: wanted[i]! } : { op: "update_style", styles: { color: wanted[i]! } }) }));
    isRough = true;
    const call = finish(page.patch(ops));
    const shown = () => places.filter((i) => look()[i]!.includes(wanted[i]!)).length;
    // Right after the answer, or already when the change is on screen.
    const isEarly = random(3) === 0;
    let answer: string | undefined;
    void call.then(({ ok, code }) => void (answer = ok ? "ok" : code));
    for (let passed = 0; passed < 60_000 && !(answer || (isEarly && shown() > 0)); passed += 20) await tick(20);
    log.push([round + ":", wanted.join(" and "), answer ?? "no answer yet", "shown " + shown()].join(" "));
    const undoAndRedo = async () => {
      const after = look();
      editor.undo();
      expect(look(), story()).toEqual(before);
      // What is still looked up takes neither the step nor the way forward.
      if (random(2) === 0) await tick(random(20_000));
      expect(look(), story()).toEqual(before);
      if (random(2) === 0) return;
      editor.redo();
      expect(look(), story()).toEqual(after);
    };
    let isUndone = shown() === places.length;
    if (isUndone) await undoAndRedo();
    else if (shown() > 0 && random(2) === 0) {
      isUndone = true;
      log.push("undone in part");
      editor.undo();
      expect(look()[2], story()).toEqual(before[2]);
    }
    await call;
    isRough = false;
    await tick(40_000);
    await finish(page.sync.flush());
    // All of it is one step, also when it came bit by bit.
    if (!isUndone && shown() === places.length) {
      log.push("undone later");
      await undoAndRedo();
      await finish(page.sync.flush());
    }
    await tick(3000);
    expect(layersIn(cells).get("b").text, story()).toBe("person " + round);
    expect(editor.state.status.state, story()).toBe("saved");
    expect(copiesIn(cells), story()).toEqual([]);
    expect([layersIn(cells).get("title"), layersIn(cells, "side").get("side"), layersIn(cells).get("b")].map(part), story()).toEqual(look());
  }
});
