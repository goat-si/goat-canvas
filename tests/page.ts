import { vi } from "vitest";
import { agentHost } from "../src/app/agentHost.ts";
import type { CanvasDoc, LayerPatchOp } from "../src/core/types.ts";
import { createEngine, ToolError } from "../src/mcp/engine.ts";
import { Editor } from "../src/state/editor.ts";
import { type MemoryCells, memoryStorage } from "../src/storage/memory.ts";
import { DocSync } from "../src/storage/sync.ts";
import { TURN_KEY } from "../src/storage/turn.ts";
import type { CanvasStorage } from "../src/storage/types.ts";
import { sampleDoc } from "./helpers.ts";

export interface Answer {
  readonly ok: boolean;
  readonly value?: any;
  readonly code?: string;
  readonly message?: string;
  readonly details?: any;
}
export type Page = Awaited<ReturnType<typeof openPage>>;

/** A test that steps in at the first write of a change means its first artboard. So the record of the turn goes past its mocks. */
function besideTurns(storage: CanvasStorage): CanvasStorage {
  const { getWithRev, set, delete: remove } = storage;
  return {
    ...storage,
    getWithRev: (key) => (key === TURN_KEY ? getWithRev(key) : storage.getWithRev(key)),
    set: (key, value, options) => (key === TURN_KEY ? set(key, value, options) : storage.set(key, value, options)),
    delete: (key, options) => (key === TURN_KEY ? remove(key, options) : storage.delete(key, options)),
    keys: (prefix) => storage.keys(prefix),
  };
}

/** One open page of the app without its screen: editor, sync and tools, wired as in `Session`. */
export async function openPage(cells: MemoryCells, name: string, change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage, seed: () => CanvasDoc = sampleDoc) {
  const editor = new Editor(sampleDoc());
  // Shared by all pages of a test, as IndexedDB and GOAT's storage are.
  const storage = change({ ...memoryStorage(cells, name), kind: "indexeddb" });
  const sync = new DocSync(besideTurns(storage), {
    getDoc: () => editor.state.doc, adopt: (doc, changed, replaced) => editor.adopt(doc, changed, replaced), typingGuard: () => editor.typingGuard(),
    onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
  });
  const { doc, empty } = await finish(sync.load());
  editor.load(empty ? seed() : doc);
  editor.sync = sync;
  editor.onDocChange = (source) => {
    if (source !== "remote") sync.noteChange();
  };
  sync.start();
  await finish(sync.flush());
  const engine = createEngine(agentHost(editor, sync, async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2 })));
  const call = (tool: string, args: unknown = {}): Promise<Answer> => engine.call(tool, args).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, code: error instanceof ToolError ? error.code : "crashed", message: String(error.message), details: error.details }),
  );
  /** What a person does in this window, stored when it answers. People never wait for an agent's turn. */
  const byHand = async (ops: readonly unknown[]): Promise<Answer> => {
    await sync.flush();
    const done = editor.edit(ops as readonly LayerPatchOp[], "Person");
    await sync.flush();
    return { ok: Boolean(done) && editor.state.status.state === "saved" };
  };
  return { editor, sync, storage, call, byHand, patch: (ops: readonly unknown[], expectedRev?: unknown) => call("patch_layers", { ops, ...(expectedRev === undefined ? {} : { expectedRev }) }) };
}

/** An open text editor, as the canvas and the inspector have one. */
export function typeInto({ editor }: Page, id: string) {
  const start = editor.state.doc;
  const before = start.nodes[id]!.text ?? "";
  let words = before;
  editor.startTyping({ id, before, now: () => words });
  return {
    id,
    write: (next: string) => void (words = next),
    finish() {
      editor.stopTyping();
      editor.commitText(start, id, words);
    },
  };
}

/** Lets the fake clock run until `work` is done. */
export async function finish<T>(work: Promise<T>, limit = 120_000): Promise<T> {
  let done = false;
  const end = () => void (done = true);
  work.then(end, end);
  for (let passed = 0; !done && passed < limit; passed += 20) await vi.advanceTimersByTimeAsync(20);
  return work;
}

/** Answers late in both directions, and tells other pages late. */
export function slow(min: number, max: number, random: () => number = Math.random): (storage: CanvasStorage) => CanvasStorage {
  const late = () => new Promise((resolve) => setTimeout(resolve, (min + random() * (max - min)) / 2));
  const around = async <T>(work: () => Promise<T>): Promise<T> => {
    await late();
    const result = await work().then((value) => () => value, (error) => () => {
      throw error;
    });
    await late();
    return result();
  };
  return (storage) => ({
    ...storage,
    getWithRev: (key) => around(() => storage.getWithRev(key)),
    set: (key, value, options) => around(() => storage.set(key, value, options)),
    delete: (key, options) => around(() => storage.delete(key, options)),
    keys: (prefix) => around(() => storage.keys(prefix)),
    onChange: (callback) => storage.onChange((event) => void late().then(() => callback(event))),
  });
}

export const stored = (cells: MemoryCells, key: string) => JSON.parse(cells.cells.get(key)?.value ?? "null");
export const layersIn = (cells: MemoryCells, frameId = "hero"): Map<string, any> => new Map((stored(cells, `canvas/frame/${frameId}`)?.nodes ?? []).map((node: any) => [node.id, node]));
export const copiesIn = (cells: MemoryCells) => [...cells.cells].filter(([key, cell]) => key.startsWith("conflict/") && cell.value !== null).map(([key]) => key);
