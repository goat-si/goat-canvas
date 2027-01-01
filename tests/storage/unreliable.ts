import type { CanvasStorage } from "../../src/storage/types.ts";

/** The same numbers for the same seed. */
export function generator(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

/** Answers late, and now and then loses the answer of a write that did land. */
export function unreliable(storage: CanvasStorage, random: (limit: number) => number, calm: () => boolean): CanvasStorage {
  const late = async <T>(work: () => Promise<T>, write: boolean): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, random(60)));
    const result = await work();
    await new Promise((resolve) => setTimeout(resolve, random(60)));
    if (write && !calm() && random(12) === 0) {
      // Sometimes only after a while, when others have built on it already.
      await new Promise((resolve) => setTimeout(resolve, random(2) * random(3000)));
      throw new Error("storage_timeout");
    }
    return result;
  };
  return {
    ...storage,
    getWithRev: (key) => late(() => storage.getWithRev(key), false),
    set: (key, value, options) => late(() => storage.set(key, value, options), true),
    delete: (key, options) => late(() => storage.delete(key, options), true),
    onChange: (callback) => storage.onChange((event) => setTimeout(callback, random(80), event)),
  };
}
