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

  it("restores a conflict copy containing a >100 KB chunked image under 256 KiB KV cap (P1-1)", async () => {
    const largeImg = `data:image/png;base64,${"B".repeat(140_000)}`;
    const cells = new MemoryCells();
    const limit = 256 * 1024;
    const makeStorage = (name: string) => {
      const base = memoryStorage(cells, name);
      return {
        ...base,
        maxValueBytes: limit,
        async set(key: string, value: string, options?: Parameters<typeof base.set>[2]) {
          if (byteLength(value) > limit) throw new Error("value_too_large");
          return base.set(key, value, options);
        },
      };
    };

    const one = new Editor(sampleDoc());
    const syncOne = new DocSync(makeStorage("one"), {
      getDoc: () => one.state.doc,
      adopt: (doc, changed) => one.adopt(doc, changed),
      onStatus: (status) => one.set({ status }),
      onConflict: (notice) => one.addConflict(notice),
    });
    await syncOne.load();
    one.sync = syncOne;
    one.onDocChange = (s) => { if (s !== "remote") syncOne.noteChange(); };
    syncOne.start();
    await syncOne.flush();

    // Put a 140 KB image in hero on client one and save.
    one.edit([{ op: "insert", parentId: "hero", node: { id: "img-1", tag: "img", name: "Banner", attrs: { src: largeImg } } }], "Add banner");
    await syncOne.flush();

    // Load client two with the same 140 KB image.
    const two = new Editor(sampleDoc());
    const syncTwo = new DocSync(makeStorage("two"), {
      getDoc: () => two.state.doc,
      adopt: (doc, changed) => two.adopt(doc, changed),
      onStatus: (status) => two.set({ status }),
      onConflict: (notice) => two.addConflict(notice),
    });
    const loadedTwo = await syncTwo.load();
    two.load(loadedTwo.doc);
    two.sync = syncTwo;
    two.onDocChange = (s) => { if (s !== "remote") syncTwo.noteChange(); };
    syncTwo.start();

    // Conflicting edits on hero from both clients.
    one.edit([{ op: "update_text", nodeId: "title", text: "One wins" }], "Edit one");
    two.edit([{ op: "update_text", nodeId: "title", text: "Two conflicts" }], "Edit two");
    await syncOne.flush();
    await syncTwo.flush();

    expect(two.state.conflicts).toHaveLength(1);
    const notice = two.state.conflicts[0]!;
    await two.resolveConflict(notice, "restore");
    expect(two.state.conflicts).toHaveLength(0);
    const restoredFrame = Object.values(two.state.doc.frames).find((frame) => frame.restoredFrom === notice.copyKey);
    expect(restoredFrame).toBeDefined();
    const restoredImg = Object.values(two.state.doc.nodes).find((node) => node.tag === "img" && node.parentId === restoredFrame!.id);
    expect(restoredImg?.attrs.src).toBe(largeImg);
    syncOne.stop();
    syncTwo.stop();
  });

  it("treats missing or corrupt chunks as unreadable during live sync instead of stripping images (P1-2)", async () => {
    const largeImg = `data:image/png;base64,${"C".repeat(80_000)}`;
    const cells = new MemoryCells();
    const storageOne = memoryStorage(cells, "one");
    const one = new Editor(sampleDoc());
    const syncOne = new DocSync(storageOne, {
      getDoc: () => one.state.doc,
      adopt: (doc, changed) => one.adopt(doc, changed),
      onStatus: (status) => one.set({ status }),
      onConflict: (notice) => one.addConflict(notice),
    });
    await syncOne.load();
    one.sync = syncOne;
    one.onDocChange = (s) => { if (s !== "remote") syncOne.noteChange(); };
    syncOne.start();
    await syncOne.flush();

    // Client two opens cleanly with the initial doc, then blocks asset reads.
    const baseTwo = memoryStorage(cells, "two");
    const storageTwo = {
      ...baseTwo,
      async getWithRev(key: string) {
        if (key.startsWith(ASSET_PREFIX)) return null;
        return baseTwo.getWithRev(key);
      },
    };
    const two = new Editor(sampleDoc());
    const syncTwo = new DocSync(storageTwo, {
      getDoc: () => two.state.doc,
      adopt: (doc, changed) => two.adopt(doc, changed),
      onStatus: (status) => two.set({ status }),
      onConflict: (notice) => two.addConflict(notice),
    });
    const loaded = await syncTwo.load();
    two.load(loaded.doc);
    two.sync = syncTwo;
    two.onDocChange = (s) => { if (s !== "remote") syncTwo.noteChange(); };
    syncTwo.start();

    // Client one saves a new image in hero; client two receives the live change with unreadable chunks.
    one.edit([
      { op: "insert", parentId: "hero", node: { id: "img-live", tag: "img", name: "Live", attrs: { src: largeImg } } },
      { op: "update_text", nodeId: "title", text: "With image" },
    ], "Add live image");
    await syncOne.flush();
    await syncTwo.flush();

    // Client two must NOT adopt a stripped version without the image.
    expect(two.state.doc.nodes["img-live"]).toBeUndefined();
    expect(two.state.doc.nodes.title?.text).toBe("Hello");
    expect(two.state.status.state).toBe("error");
    syncOne.stop();
    syncTwo.stop();
  });

  it("preserves literal goat-asset:// strings in ordinary user text across save and reload (P1-3)", async () => {
    const literal = `See ref goat-asset://sha256/${"a".repeat(64)}?chunks=1 for details`;
    const cells = new MemoryCells();
    const editor = new Editor(sampleDoc());
    const sync = new DocSync(memoryStorage(cells, "one"), {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    await sync.load();
    editor.sync = sync;
    editor.onDocChange = (s) => { if (s !== "remote") sync.noteChange(); };
    sync.start();
    editor.edit([{ op: "update_text", nodeId: "title", text: literal }], "Type asset-like text");
    await sync.flush();
    expect(editor.state.status.state).toBe("saved");
    sync.stop();

    const sync2 = new DocSync(memoryStorage(cells, "two"), {
      getDoc: () => editor.state.doc,
      adopt: () => {},
      onStatus: () => {},
      onConflict: () => {},
    });
    const loaded = await sync2.load();
    expect(loaded.problems).toEqual([]);
    expect(loaded.doc.nodes.title?.text).toBe(literal);
    sync2.stop();
  });

  it("enforces writesPerMinute per asset chunk and resumes from already-stored chunks (P1-5)", async () => {
    // ~36 KB base64 (> 32 KiB inline threshold) -> 4 chunks at maxValueBytes = 11,024 (chunkLimit = 10,000).
    const largeImg = `data:image/png;base64,${"D".repeat(36_000)}`;
    const cells = new MemoryCells();
    const writtenAssetKeys: string[] = [];
    const base = memoryStorage(cells, "budget");
    const storage = {
      ...base,
      maxValueBytes: 11_024,
      writesPerMinute: 20,
      async set(key: string, value: string, options?: Parameters<typeof base.set>[2]) {
        if (key.startsWith(ASSET_PREFIX)) writtenAssetKeys.push(key);
        return base.set(key, value, options);
      },
    };
    const editor = new Editor(sampleDoc());
    const sync = new DocSync(storage, {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    await sync.load();
    editor.sync = sync;
    editor.onDocChange = (s) => { if (s !== "remote") sync.noteChange(); };
    sync.start();
    await sync.flush();

    // Start a fresh sync with writesPerMinute = 2 so a 4-chunk upload must pause mid-asset.
    writtenAssetKeys.length = 0;
    const syncLimited = new DocSync({
      ...base,
      maxValueBytes: 11_024,
      writesPerMinute: 2,
      async set(key: string, value: string, options?: Parameters<typeof base.set>[2]) {
        if (key.startsWith(ASSET_PREFIX)) writtenAssetKeys.push(key);
        return base.set(key, value, options);
      },
    }, {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    await syncLimited.load();
    syncLimited.start();
    editor.edit([{ op: "insert", parentId: "hero", node: { id: "img-chunked", tag: "img", name: "Big", attrs: { src: largeImg } } }], "Add big");
    await syncLimited.flush();

    // Strictly bounded by writesPerMinute (2) — paused mid-upload instead of bursting all 4 chunks.
    expect(writtenAssetKeys.length).toBe(2);
    expect(editor.state.status.state).toBe("unsaved");
    const firstBatchCount = writtenAssetKeys.length;
    syncLimited.stop();

    // A resumed save with fresh budget skips already-stored chunks 0..1 and only writes remaining chunks 2..3.
    const syncResume = new DocSync({
      ...base,
      maxValueBytes: 11_024,
      writesPerMinute: 20,
      async set(key: string, value: string, options?: Parameters<typeof base.set>[2]) {
        if (key.startsWith(ASSET_PREFIX)) writtenAssetKeys.push(key);
        return base.set(key, value, options);
      },
    }, {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    await syncResume.load();
    syncResume.start();
    await syncResume.flush();
    expect(editor.state.status.state).toBe("saved");
    // No chunk index was written twice (total unique chunks == total writes == 4).
    expect(new Set(writtenAssetKeys).size).toBe(writtenAssetKeys.length);
    expect(writtenAssetKeys.length).toBe(4);
    expect(writtenAssetKeys.length).toBeGreaterThan(firstBatchCount);
    sync.stop();
    syncResume.stop();
  });
});
