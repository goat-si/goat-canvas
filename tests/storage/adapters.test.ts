import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { goatStorage } from "../../src/storage/goat.ts";
import { indexedDbStorage } from "../../src/storage/indexeddb.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import type { CanvasStorage, StorageChange } from "../../src/storage/types.ts";

/** A v2 host over shared cells, shaped like contract 2.1. */
function v2Host(cells: MemoryCells, source: string): GoatStorage {
  const inner = memoryStorage(cells, source);
  return {
    get: async (key) => (await inner.getWithRev(key))?.value ?? null,
    getWithRev: inner.getWithRev,
    set: inner.set,
    delete: inner.delete,
    keys: async () => inner.keys(""),
    onChange: inner.onChange,
  };
}

const pairs: [string, () => Promise<[CanvasStorage, CanvasStorage]>][] = [
  ["IndexedDB", async () => {
    const name = `test-${Math.random()}`;
    return [await indexedDbStorage(name), await indexedDbStorage(name)];
  }],
  ["GOAT bridge", async () => {
    const cells = new MemoryCells();
    return [goatStorage(v2Host(cells, "one")), goatStorage(v2Host(cells, "two"))];
  }],
];

describe.each(pairs)("%s storage", (_name, open) => {
  it("counts revisions, refuses a stale write and tells the other client", async () => {
    const [one, two] = await open();
    const events: StorageChange[] = [];
    two.onChange((event) => events.push(event));
    expect(await one.set("canvas/a", "1", { expectedRev: 0 })).toEqual({ rev: 1 });
    await expect(two.set("canvas/a", "x", { expectedRev: 0 })).rejects.toThrow("conflict");
    expect(await two.getWithRev("canvas/a")).toEqual({ value: "1", rev: 1 });
    expect(await two.set("canvas/a", "2", { expectedRev: 1 })).toEqual({ rev: 2 });
    await expect(one.delete("canvas/a", { expectedRev: 1 })).rejects.toThrow("conflict");
    expect(await one.delete("canvas/a", { expectedRev: 2 })).toBe(true);
    expect(await one.getWithRev("canvas/a")).toBeNull();
    expect(await one.delete("canvas/a")).toBe(false);
    expect((await one.set("canvas/a", "3", { expectedRev: 0 })).rev).toBeGreaterThan(3);
    await one.set("other/b", "1");
    expect(await two.keys("canvas/")).toEqual(["canvas/a"]);
    await expect.poll(() => events.filter((event) => event.key === "canvas/a" && event.op === "delete").length).toBe(1);
    one.close();
    two.close();
  });
});

describe("a host with the first bridge version", () => {
  it("is used without revisions instead of failing", async () => {
    const kept = new Map<string, string>();
    const calls: unknown[][] = [];
    const storage = goatStorage({
      get: async (key) => kept.get(key) ?? null,
      set: async (...args) => {
        calls.push(args);
        kept.set(args[0], args[1]);
        return null;
      },
      delete: async (key) => kept.delete(key),
      keys: async () => [...kept.keys()],
    });
    expect(storage.optimistic).toBe(false);
    expect(await storage.set("canvas/a", "1", { expectedRev: 0 })).toEqual({ rev: 0 });
    expect(calls[0]).toEqual(["canvas/a", "1", undefined]);
    kept.set("conflict/x", "1");
    expect(await storage.keys("canvas/")).toEqual(["canvas/a"]);
    expect(await storage.getWithRev("canvas/a")).toEqual({ value: "1", rev: 0 });
    storage.onChange(() => {})();
  });
});
