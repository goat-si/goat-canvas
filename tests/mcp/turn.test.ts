import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { Turn, TURN_KEY } from "../../src/storage/turn.ts";
import { finish, layersIn, openPage, slow, stored } from "../page.ts";

const FRAME = "canvas/frame/";
const box = (id: string, parentId = "hero") => ({ op: "insert", parentId, node: { id, tag: "div" } });
const style = (nodeId: string, color: string) => ({ op: "update_style" as const, nodeId, styles: { color } });
const held = (cells: MemoryCells) => cells.cells.get(TURN_KEY)?.value ?? null;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("agents take turns with changes of several artboards", () => {
  it("so nobody builds on a change that is taken back", async () => {
    const cells = new MemoryCells();
    const [a, b] = [await openPage(cells, "a", slow(40, 40)), await openPage(cells, "b", slow(10, 10))];
    const send = a.storage.set;
    vi.spyOn(a.storage, "set").mockImplementation((key, value, options) => (key === FRAME + "side" ? Promise.reject(new Error("quota_exceeded")) : send(key, value, options)));
    const first = a.patch([style("title", "red"), style("side", "red")]);
    // The first half is stored now. For B it looks as if there were nothing left to do.
    while (layersIn(cells).get("title").styles.color !== "red") await vi.advanceTimersByTimeAsync(5);
    await vi.advanceTimersByTimeAsync(10);
    const second = b.patch([style("title", "red")]);
    expect(await finish(first)).toMatchObject({ ok: false, code: "not_saved" });
    expect(await finish(second)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect([layersIn(cells).get("title").styles.color, held(cells)]).toEqual(["red", null]);
  });

  it("without holding up the person in the window of an agent that waits", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a");
    await memoryStorage(cells, "b").set(TURN_KEY, "turn-b");
    const answer = page.patch([box("x"), box("y", "side")]);
    await vi.advanceTimersByTimeAsync(300);
    page.editor.edit([style("title", "blue")], "Person");
    await vi.advanceTimersByTimeAsync(1000);
    expect(layersIn(cells).get("title").styles.color).toBe("blue");
    expect(layersIn(cells).has("x")).toBe(false);
    await memoryStorage(cells, "b").delete(TURN_KEY);
    expect(await finish(answer)).toMatchObject({ ok: true });
    expect([layersIn(cells).has("x"), layersIn(cells, "side").has("y")]).toEqual([true, true]);
  });

  it("and only look while they wait, so that their writes do not run out", async () => {
    const cells = new MemoryCells();
    let writes = 0;
    const page = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => {
      writes += 1;
      return storage.set(key, value, options);
    } }));
    await memoryStorage(cells, "b").set(TURN_KEY, "turn-b");
    writes = 0;
    const answer = page.patch([box("x"), box("y", "side")]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(writes).toBeLessThanOrEqual(1);
    await memoryStorage(cells, "b").delete(TURN_KEY);
    expect(await finish(answer)).toMatchObject({ ok: true });
  });

  it("and go on when the holder has disappeared, still within the time for an answer", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a");
    await memoryStorage(cells, "b").set(TURN_KEY, "turn-b");
    const start = Date.now();
    expect(await finish(page.patch([box("x"), box("y", "side")]))).toMatchObject({ ok: true });
    expect(Date.now() - start).toBeLessThan(8000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(held(cells)).toBeNull();
  });

  it("and say that nothing was applied when it is never free", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a");
    const other = memoryStorage(cells, "b");
    let n = 0;
    const busy = setInterval(() => void other.set(TURN_KEY, "turn-" + (n += 1)), 1000);
    await other.set(TURN_KEY, "turn-0");
    const start = Date.now();
    const answer = await finish(page.patch([box("x"), box("y", "side")]));
    expect(answer).toMatchObject({ ok: false, code: "not_saved" });
    expect(Date.now() - start).toBeLessThan(13_000);
    clearInterval(busy);
    await vi.advanceTimersByTimeAsync(30_000);
    expect([layersIn(cells).has("x"), layersIn(cells, "side").has("y")]).toEqual([false, false]);
  });

  it("but need none to delete in a full storage, and none for a change of one artboard", async () => {
    const cells = new MemoryCells();
    const keys: string[] = [];
    cells.listeners.add(({ key }) => void keys.push(key));
    const page = await openPage(cells, "a", (storage) => ({
      ...storage, set: (key, value, options) => (cells.cells.has(key) ? storage.set(key, value, options) : Promise.reject(new Error("quota_exceeded"))),
    }));
    // Everything was new in the beginning, so the document has to be there first.
    expect(stored(cells, FRAME + "hero")).toBeNull();
    const ready = await openPage(cells, "b");
    await vi.advanceTimersByTimeAsync(10_000);
    keys.length = 0;
    expect(await finish(ready.patch([box("x")]))).toMatchObject({ ok: true });
    expect(keys).toEqual([FRAME + "hero"]);
    expect(await finish(page.patch([{ op: "delete", nodeId: "side" }]))).toMatchObject({ ok: true });
    expect(stored(cells, FRAME + "side")).toBeNull();
    expect(await finish(page.patch([box("y"), { op: "insert", parentId: "page-1", node: { id: "new", tag: "div" } }]))).toMatchObject({ ok: false, code: "not_saved" });
    expect([layersIn(cells).has("y"), stored(cells, FRAME + "new")]).toEqual([false, null]);
  });

  it("know their own record again when the answer to it got lost", async () => {
    const cells = new MemoryCells();
    const storage = memoryStorage(cells, "a");
    const turn = new Turn(storage, async (key, value, rev) => {
      if (value === null) {
        await storage.delete(key, { expectedRev: rev });
        return 0;
      }
      await storage.set(key, value, { expectedRev: rev });
      throw new Error("storage_failed");
    });
    expect(await turn.take({ keys: [], steps: "" })).toBe(true);
    expect(await new Turn(storage, async () => 0).look()).toBe("held");
    await turn.give();
    expect(held(cells)).toBeNull();
  });
});

