import { createId } from "../core/ids.ts";
import { type CanvasStorage, conflictError, type StorageChange } from "./types.ts";

/** A deleted key keeps its row with `value: null`, so its revision goes on counting if it is created again. */
interface Row {
  readonly key: string;
  readonly value: string | null;
  readonly rev: number;
}

const STORE = "records";

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("storage_failed"));
    request.onblocked = () => reject(new Error("storage_blocked"));
  });
}

const wait = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("storage_failed"));
  });

/** Storage of a plain browser tab, with the same revision rules as a GOAT host and a broadcast to the other tabs. */
export async function indexedDbStorage(name = "goat-canvas"): Promise<CanvasStorage> {
  const database = await openDatabase(name);
  const source = createId("tab");
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(`${name}:changes`) : null;
  const listeners = new Set<(event: StorageChange) => void>();
  if (channel) {
    channel.onmessage = (event: MessageEvent<StorageChange>) => {
      for (const listener of listeners) listener(event.data);
    };
  }
  const read = async (key: string) => (await wait(database.transaction(STORE).objectStore(STORE).get(key))) as Row | undefined;

  /** Reads, compares and writes inside one transaction, so another tab cannot come in between. */
  const write = (key: string, value: string | null, expected: number | undefined) =>
    new Promise<number>((resolve, reject) => {
      const transaction = database.transaction(STORE, "readwrite");
      const store = transaction.objectStore(STORE);
      let rev = 0;
      let failure: Error | null = null;
      const request = store.get(key);
      request.onsuccess = () => {
        const row = request.result as Row | undefined;
        const current = row && row.value !== null ? row.rev : 0;
        if (expected !== undefined && expected !== current) {
          failure = conflictError();
          transaction.abort();
          return;
        }
        rev = (row?.rev ?? 0) + 1;
        store.put({ key, value, rev } satisfies Row);
      };
      transaction.oncomplete = () => {
        channel?.postMessage({ key, rev, op: value === null ? "delete" : "set", source } satisfies StorageChange);
        resolve(rev);
      };
      transaction.onabort = () => {
        const quota = transaction.error?.name === "QuotaExceededError";
        reject(failure ?? new Error(quota ? "quota_exceeded" : "storage_failed"));
      };
    });

  return {
    kind: "indexeddb",
    optimistic: true,
    maxValueBytes: 32 * 1024 * 1024,
    writesPerMinute: Number.POSITIVE_INFINITY,
    saveDelayMs: 250,
    async getWithRev(key) {
      const row = await read(key);
      return row && row.value !== null ? { value: row.value, rev: row.rev } : null;
    },
    async set(key, value, options) {
      return { rev: await write(key, value, options?.expectedRev) };
    },
    async delete(key, options) {
      const row = await read(key);
      if (!row || row.value === null) return false;
      await write(key, null, options?.expectedRev);
      return true;
    },
    async keys(prefix) {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const rows = (await wait(database.transaction(STORE).objectStore(STORE).getAll(range))) as Row[];
      return rows.filter((row) => row.value !== null).map((row) => row.key);
    },
    onChange(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    close() {
      channel?.close();
      database.close();
    },
  };
}
