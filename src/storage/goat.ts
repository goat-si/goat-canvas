import type { CanvasStorage } from "./types.ts";

const KIB = 1024;

/** The storage a GOAT host gives an app frame. A host without `getWithRev` gets last-write-wins, because it ignores `expectedRev`. */
export function goatStorage(bridge: GoatStorage): CanvasStorage {
  const optimistic = typeof bridge.getWithRev === "function";
  return {
    kind: "goat",
    optimistic,
    maxValueBytes: 256 * KIB,
    writesPerMinute: 24,
    saveDelayMs: 900,
    async getWithRev(key) {
      if (bridge.getWithRev) return (await bridge.getWithRev(key)) ?? null;
      const value = await bridge.get(key);
      return value === null || value === undefined ? null : { value, rev: 0 };
    },
    async set(key, value, options) {
      const result = await bridge.set(key, value, optimistic ? options : undefined);
      return { rev: typeof result?.rev === "number" ? result.rev : 0 };
    },
    async delete(key, options) {
      return (await bridge.delete(key, optimistic ? options : undefined)) === true;
    },
    async keys(prefix) {
      return (await bridge.keys(prefix)).filter((key) => key.startsWith(prefix));
    },
    onChange: (callback) => bridge.onChange?.(callback) ?? (() => {}),
    close: () => {},
  };
}
