import { type CanvasStorage, conflictError, type StorageChange } from "./types.ts";

interface Cell {
  value: string | null;
  rev: number;
}

/** Shared by several `memoryStorage` clients in tests. A page without any storage uses one of its own. */
export class MemoryCells {
  readonly cells = new Map<string, Cell>();
  readonly listeners = new Set<(event: StorageChange) => void>();
}

/** Keeps values as long as the page lives. Same revision rules as the other adapters. */
export function memoryStorage(shared = new MemoryCells(), source = "memory"): CanvasStorage {
  const { cells, listeners } = shared;
  const mine = new Set<(event: StorageChange) => void>();
  const write = (key: string, value: string | null, expected: number | undefined): number => {
    const cell = cells.get(key) ?? { value: null, rev: 0 };
    if (expected !== undefined && expected !== (cell.value === null ? 0 : cell.rev)) throw conflictError();
    const rev = cell.rev + 1;
    cells.set(key, { value, rev });
    for (const listener of listeners) listener({ key, rev, op: value === null ? "delete" : "set", source });
    return rev;
  };
  return {
    kind: "memory",
    optimistic: true,
    maxValueBytes: Number.POSITIVE_INFINITY,
    writesPerMinute: Number.POSITIVE_INFINITY,
    saveDelayMs: 100,
    async getWithRev(key) {
      const cell = cells.get(key);
      return cell && cell.value !== null ? { value: cell.value, rev: cell.rev } : null;
    },
    async set(key, value, options) {
      return { rev: write(key, value, options?.expectedRev) };
    },
    async delete(key, options) {
      if ((cells.get(key)?.value ?? null) === null) return false;
      write(key, null, options?.expectedRev);
      return true;
    },
    async keys(prefix) {
      return [...cells].filter(([key, cell]) => cell.value !== null && key.startsWith(prefix)).map(([key]) => key);
    },
    onChange(callback) {
      listeners.add(callback);
      mine.add(callback);
      return () => listeners.delete(callback);
    },
    close() {
      for (const listener of mine) listeners.delete(listener);
    },
  };
}
