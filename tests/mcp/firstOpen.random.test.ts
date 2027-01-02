import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentHost } from "../../src/app/agentHost.ts";
import { createDemoDoc } from "../../src/core/seed.ts";
import type { CanvasDoc } from "../../src/core/types.ts";
import { createEngine } from "../../src/mcp/engine.ts";
import { Editor } from "../../src/state/editor.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const SEEDS = Number(process.env.OPEN_SEEDS ?? 60);
const FIRST = Number(process.env.OPEN_FIRST ?? 1);
const textLayer = ({ nodes }: CanvasDoc, text: string) => Object.values(nodes).find((node) => node.text === text)?.id;

it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("two windows that open at the same moment on an empty storage both get their change into the design (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const cells = new MemoryCells();
  const late = () => new Promise((resolve) => setTimeout(resolve, random(40)));
  const open = async (name: string, find: string, text: string) => {
    await late();
    const editor = new Editor();
    const inner = memoryStorage(cells, name);
    const sync = new DocSync({
      ...inner, kind: "goat",
      getWithRev: async (key) => (await late(), inner.getWithRev(key)),
      keys: async (prefix) => (await late(), inner.keys(prefix)),
      async set(key, value, options) {
        await late();
        const answer = await inner.set(key, value, options);
        await late();
        return answer;
      },
    }, { getDoc: () => editor.state.doc, adopt: (doc, changed, replaced) => editor.adopt(doc, changed, replaced), typingGuard: () => editor.typingGuard(), onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice) });
    const { doc, empty } = await sync.load(createDemoDoc);
    editor.load(empty ? createDemoDoc() : doc);
    editor.sync = sync;
    editor.onDocChange = (source) => void (source !== "remote" && sync.noteChange());
    sync.start();
    const engine = createEngine(agentHost(editor, sync, { screenshot: async () => ({ dataUrl: "", width: 1, height: 1 }), picture: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2, scale: 1 }) }));
    // Also if the other window has stored only a part of the design by now, an agent must not hear that there is nothing in it.
    const { layers } = (await engine.call("find_layers", { query: find })) as { layers: { id: string }[] };
    const id = layers[0]?.id ?? "";
    expect(id, `${name} finds its layer in the first search`).not.toBe("");
    const ops = [{ op: "update_text" as const, nodeId: id, text }];
    if (name === "one" && seed % 3 === 0) editor.edit(ops, "Person");
    else await engine.call("patch_layers", { ops });
    return editor;
  };
  const second = seed % 2 === 0 ? "Choose Team" : "Start free";
  const work = Promise.all([open("one", "Release notes, drafted from what you merged", "From one"), open("two", second, "From two")]);
  await vi.advanceTimersByTimeAsync(12_000);
  const windows = await work;
  const stored = [...cells.cells].filter(([key]) => key.startsWith("canvas/frame/")).map(([, { value }]) => value).join();
  expect([stored.includes('"From one"'), stored.includes('"From two"')], "both are in the design").toEqual([true, true]);
  for (const { state } of windows) {
    expect([textLayer(state.doc, "From one"), textLayer(state.doc, "From two")].every(Boolean)).toBe(true);
    expect(state.status.state).toBe("saved");
    expect(Object.keys(state.doc.frames), "the starter design is there once").toHaveLength(3);
  }
  expect([...cells.cells].filter(([key, { value }]) => key.startsWith("conflict/") && value !== null).map(([key]) => key), "nobody needs a copy").toEqual([]);
});
