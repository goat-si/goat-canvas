import { describe, expect, it } from "vitest";
import { Editor } from "../../src/state/editor.ts";
import { ASSET_CHUNK_BYTES, ASSET_PREFIX, extractFrameAssets, sha256Hex } from "../../src/storage/assets.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import { sampleDoc } from "../helpers.ts";

const byteLength = (text: string) => new TextEncoder().encode(text).length;

describe("content-addressed chunked asset storage", () => {
  it("computes exact FIPS 180-4 SHA-256 hex digests synchronously", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("saves, deduplicates, and reloads a >300 KB image under GOAT's 256 KiB KV ceiling", async () => {
    // 230,680 raw bytes -> 307,576 base64 chars (~307.6 KB > 256 KiB KV cap).
    const payload = "A".repeat(307_576);
    const largePng = `data:image/png;base64,${payload}`;
    const cells = new MemoryCells();
    const limit = 256 * 1024;
    let assetWrites = 0;

    const makeStorage = (name: string) => {
      const base = memoryStorage(cells, name);
      return {
        ...base,
        maxValueBytes: limit,
        async set(key: string, value: string, options?: Parameters<typeof base.set>[2]) {
          if (byteLength(value) > limit) throw new Error("value_too_large");
          if (key.startsWith(ASSET_PREFIX)) assetWrites += 1;
          return base.set(key, value, options);
        },
      };
    };

    const editor = new Editor(sampleDoc());
    const sync = new DocSync(makeStorage("one"), {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    await sync.load();
    editor.sync = sync;
    editor.onDocChange = (source) => { if (source !== "remote") sync.noteChange(); };
    sync.start();
    await sync.flush();

    editor.edit([{
      op: "insert",
      parentId: "hero",
      node: { id: "hero-photo", tag: "img", name: "Photo", attrs: { src: largePng, alt: "Photo" }, styles: { width: "400px", height: "300px" } },
    }], "Insert photo");
    await sync.flush();

    expect(editor.state.status.state).toBe("saved");
    const assetKeys = [...cells.cells.keys()].filter((key) => key.startsWith(ASSET_PREFIX)).sort();
    expect(assetKeys.length).toBeGreaterThanOrEqual(2);
    for (const [key, cell] of cells.cells) {
      if (cell.value === null) continue;
      expect(byteLength(cell.value)).toBeLessThanOrEqual(limit);
      if (key.startsWith(ASSET_PREFIX)) expect(byteLength(cell.value)).toBeLessThanOrEqual(ASSET_CHUNK_BYTES);
    }

    // Re-saving another edit on the same artboard writes 0 new asset chunks.
    const writesAfterFirstSave = assetWrites;
    editor.edit([{ op: "update_text", nodeId: "title", text: "Updated title" }], "Edit title");
    await sync.flush();
    expect(editor.state.status.state).toBe("saved");
    expect(assetWrites).toBe(writesAfterFirstSave);
    sync.stop();

    // Fresh client reloads from KV storage and hydrates the exact 307 KB data URL.
    const reloaded = new Editor(sampleDoc());
    const sync2 = new DocSync(makeStorage("two"), {
      getDoc: () => reloaded.state.doc,
      adopt: (doc, changed) => reloaded.adopt(doc, changed),
      onStatus: (status) => reloaded.set({ status }),
      onConflict: (notice) => reloaded.addConflict(notice),
    });
    const loaded = await sync2.load();
    expect(loaded.problems).toEqual([]);
    expect(loaded.doc.nodes["hero-photo"]?.attrs.src).toBe(largePng);
    expect(loaded.doc.nodes.title?.text).toBe("Updated title");
    sync2.stop();

    // Tampered chunk fails integrity check and is not silently accepted.
    const firstChunkKey = assetKeys[0]!;
    cells.cells.set(firstChunkKey, { value: "corrupted-chunk", rev: 99 });
    const sync3 = new DocSync(makeStorage("three"), {
      getDoc: () => reloaded.state.doc,
      adopt: () => {},
      onStatus: () => {},
      onConflict: () => {},
    });
    const corrupted = await sync3.load();
    expect(corrupted.problems.some((line) => line.includes("hero"))).toBe(true);
    sync3.stop();
  });

  it("leaves small inline images untouched while chunking large ones", () => {
    const small = `{"src":"data:image/png;base64,iVBORw0KGgo="}`;
    expect(extractFrameAssets(small).assets).toHaveLength(0);
    expect(extractFrameAssets(small).frameJson).toBe(small);
  });
});
