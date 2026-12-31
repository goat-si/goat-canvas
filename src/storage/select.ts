import { goatStorage } from "./goat.ts";
import { indexedDbStorage } from "./indexeddb.ts";
import { memoryStorage } from "./memory.ts";
import type { CanvasStorage } from "./types.ts";

/** GOAT's storage when the bridge is there, IndexedDB in a plain tab, and memory where a sandbox allows neither. */
export async function selectStorage(host: Pick<Window, "goat"> = window): Promise<CanvasStorage> {
  if (host.goat?.storage) return goatStorage(host.goat.storage);
  try {
    return await indexedDbStorage();
  } catch {
    return memoryStorage();
  }
}
