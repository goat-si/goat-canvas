import { vi } from "vitest";
import { agentHost } from "../src/app/agentHost.ts";
import type { CanvasDoc, LayerPatchOp } from "../src/core/types.ts";
import { createEngine, ToolError } from "../src/mcp/engine.ts";
import { OpenText } from "../src/interaction/openText.ts";
import { Editor } from "../src/state/editor.ts";
import { type MemoryCells, memoryStorage } from "../src/storage/memory.ts";
import { DocSync } from "../src/storage/sync.ts";
import type { CanvasStorage } from "../src/storage/types.ts";
import { sampleDoc } from "./helpers.ts";

const FRAME = "canvas/frame/";

export interface Answer {
  readonly ok: boolean;
  readonly value?: any;
  readonly code?: string;
  readonly message?: string;
  readonly details?: any;
}
export type Page = Awaited<ReturnType<typeof openPage>>;

/** An agent's layers get IDs that begin with the one it has chosen. Finds the layer under the chosen name, as an agent does with the answer. */
export function realId(ids: Iterable<string>, id: string): string {
  const all = [...ids];
  if (all.includes(id)) return id;
  const like = all.filter((item) => item.startsWith(id + "-") && /^[0-9a-z]{12}$/.test(item.slice(id.length + 1)));
  return like.length === 1 ? like[0]! : id;
}
/** Layers by their ID, or by the name that an agent has chosen for it. */
class Layers extends Map<string, any> {
  override get(id: string) {
    return super.get(realId(super.keys(), id));
  }
  override has(id: string) {
    return super.has(realId(super.keys(), id));
  }
}
/** What this page shows. */
export const shownIn = ({ editor }: Pick<Page, "editor">): Map<string, any> => new Layers(Object.entries(editor.state.doc.nodes));

/** One open page of the app without its screen: editor, sync and tools, wired as in `Session`. */
export async function openPage(cells: MemoryCells, name: string, change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage, seed: () => CanvasDoc = sampleDoc) {
  const editor = new Editor(sampleDoc());
  // Shared by all pages of a test, as IndexedDB and GOAT's storage are.
  const storage = change({ ...memoryStorage(cells, name), kind: "indexeddb" });
  const sync = new DocSync(storage, {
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
  const engine = createEngine(agentHost(editor, sync, { screenshot: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2 }), picture: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2, scale: 1 }) }));
  /** Operations name layers as the agent that made them would: by the IDs from the answer. */
  const named = (ops: readonly unknown[]): readonly unknown[] => {
    const all = [...new Set([...Object.keys(editor.state.doc.nodes), ...[...cells.cells].flatMap(([key, { value }]) => (key.startsWith("canvas/frame/") && value !== null ? JSON.parse(value).nodes.map(({ id: layer }: { id: string }) => layer) : []))])];
    const own = new Set(ops.flatMap((op: any) => (op.op === "insert" && op.node.id ? [op.node.id] : [])));
    return ops.map((op: any) => ({ ...op, ...Object.fromEntries(["nodeId", "parentId", "linkToArtboardId"].filter((key) => typeof op[key] === "string" && !own.has(op[key])).map((key) => [key, realId(all, op[key])])) }));
  };
  const call = (tool: string, args: unknown = {}): Promise<Answer> => engine.call(tool, args).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, code: error instanceof ToolError ? error.code : "crashed", message: String(error.message), details: error.details }),
  );
  /** What a person does in this window, stored when it answers. */
  const byHand = async (ops: readonly unknown[]): Promise<Answer> => {
    await sync.flush();
    const done = editor.edit(named(ops) as readonly LayerPatchOp[], "Person");
    await sync.flush();
    return { ok: Boolean(done) && editor.state.status.state === "saved" };
  };
  return { editor, sync, storage, call, byHand, patch: (ops: readonly unknown[], expectedRev?: unknown) => call("patch_layers", { ops: named(ops), ...(expectedRev === undefined ? {} : { expectedRev }) }) };
}

/** An open text editor, as the canvas and the inspector have one. */
export function typeInto({ editor }: Page, id: string) {
  let words = editor.state.doc.nodes[id]!.text ?? "";
  const open = new OpenText(editor, id, () => words);
  return {
    id,
    words: () => words,
    write(next: string) {
      words = next;
      editor.noteTyping();
    },
    /** The page is out of sight, or it begins to go away. */
    hide: () => open.store(false),
    leave: () => open.store(true),
    isTyped: () => open.isTyped,
    finish: () => open.close(true),
    escape: () => open.close(false),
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
export const layersIn = (cells: MemoryCells, frameId = "hero"): Map<string, any> => new Layers((stored(cells, FRAME + realId([...cells.cells.keys()].filter((key) => key.startsWith(FRAME)).map((key) => key.slice(FRAME.length)), frameId))?.nodes ?? []).map((node: any) => [node.id, node]));
export const copiesIn = (cells: MemoryCells) => [...cells.cells].filter(([key, cell]) => key.startsWith("conflict/") && cell.value !== null).map(([key]) => key);
