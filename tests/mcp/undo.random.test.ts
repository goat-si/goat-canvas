import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryCells } from "../../src/storage/memory.ts";
import { copiesIn, finish, layersIn, openPage } from "../page.ts";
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
