import { describe, expect, it } from "vitest";
import { CONFLICT_PREFIX, FRAME_PREFIX, serializeFrame } from "../../src/core/records.ts";
import {
  dismissConflictCopy,
  listConflictCopies,
  OfflineWriteQueue,
  parseConflictKey,
  restoreConflictCopy,
  restoreMarkerKey,
} from "../../src/storage/conflicts.ts";
import { completeRestore } from "../../src/storage/restore.ts";
import { DocSync } from "../../src/storage/sync.ts";
import { goatStorage } from "../../src/storage/goat.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

interface HostSetCall {
  readonly key: string;
  readonly value: string;
  readonly options?: { expectedRev?: number; keepConflict?: boolean };
}

/** Simulated GOAT Host v2 KV bridge that honors expectedRev, keepConflict, and HTTP 409 conflict copy creation. */
function goatHostWith409() {
  const cells = new Map<string, { value: string | null; rev: number }>();
  const setCalls: HostSetCall[] = [];
  const bridge: GoatStorage = {
    async get(key) {
      return cells.get(key)?.value ?? null;
    },
    async getWithRev(key) {
      const cell = cells.get(key);
      return cell && cell.value !== null ? { value: cell.value, rev: cell.rev } : null;
    },
    async set(key, value, options?: { expectedRev?: number; keepConflict?: boolean }) {
      setCalls.push({ key, value, options });
      const cell = cells.get(key) ?? { value: null, rev: 0 };
      const current = cell.value === null ? 0 : cell.rev;
      if (options?.expectedRev !== undefined && options.expectedRev !== current) {
        let conflictKey: string | undefined;
        if (options.keepConflict) {
          conflictKey = `${CONFLICT_PREFIX}${key}/${Date.now() + setCalls.length}`;
          cells.set(conflictKey, { value, rev: 1 });
        }
        const err = Object.assign(new Error("HTTP 409 conflict"), { status: 409, code: "HTTP_409", ...(conflictKey ? { conflictKey } : {}) });
        throw err;
      }
      const rev = cell.rev + 1;
      cells.set(key, { value, rev });
      return { rev };
    },
    async delete(key, options) {
      const cell = cells.get(key);
      if (!cell || cell.value === null) return false;
      if (options?.expectedRev !== undefined && options.expectedRev !== cell.rev) {
        throw Object.assign(new Error("HTTP 409 conflict"), { status: 409 });
      }
      cells.set(key, { value: null, rev: cell.rev + 1 });
      return true;
    },
    async keys(prefix = "") {
      return [...cells.entries()].filter(([k, v]) => v.value !== null && k.startsWith(prefix)).map(([k]) => k);
    },
  };
  return { cells, setCalls, storage: goatStorage(bridge) };
}

describe("GOAT storage keepConflict + expectedRev: 0 + HTTP 409 recovery", () => {
  it("passes keepConflict: true with expectedRev: 0 on first create and preserves HTTP 409 conflict copies", async () => {
    const { cells, setCalls, storage } = goatHostWith409();
    const base = sampleDoc();
    const remoteDoc = apply(base, [{ op: "update_text", nodeId: "title", text: "Remote Winner" }]);
    const localDoc = apply(base, [{ op: "update_text", nodeId: "title", text: "Local Preserved" }]);

    // First create uses expectedRev: 0 and automatically sends keepConflict: true.
    const created = await storage.set(`${FRAME_PREFIX}hero`, serializeFrame(remoteDoc, "hero")!, { expectedRev: 0 });
    expect(created).toEqual({ rev: 1 });
    expect(setCalls[0]?.options).toEqual({ expectedRev: 0, keepConflict: true });

    // Competing create with expectedRev: 0 hits HTTP 409, is normalized to "conflict", and preserves conflict copy.
    let caught: unknown = null;
    try {
      await storage.set(`${FRAME_PREFIX}hero`, serializeFrame(localDoc, "hero")!, { expectedRev: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("conflict");
    expect((caught as { conflictKey?: string }).conflictKey).toMatch(/^conflict\/canvas\/frame\/hero\/\d+$/);
    expect(setCalls[1]?.options).toEqual({ expectedRev: 0, keepConflict: true });

    // List conflict copies, restore side-by-side without losing remote, and confirm copy was dismissed.
    const listed = await listConflictCopies(storage, "hero");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ frameId: "hero", name: "Hero", sourceKey: "canvas/frame/hero" });

    const restored = await restoreConflictCopy(storage, remoteDoc, listed[0]!.copyKey);
    expect(restored.dismissed).toBe(true);
    expect(restored.frameId).not.toBe("hero");
    expect(treeProblems(restored.doc)).toEqual([]);
    expect(Object.keys(restored.doc.frames)).toHaveLength(3);
    expect(restored.doc.nodes.title?.text).toBe("Remote Winner");
    const restoredTexts = Object.values(restored.doc.nodes).map((n) => n.text).filter(Boolean);
    expect(restoredTexts).toContain("Local Preserved");
    expect(await listConflictCopies(storage)).toEqual([]);
    expect(cells.get(listed[0]!.copyKey)?.value).toBeNull();
  });

  it("puts the person's text on top without a copy when reading the other version fails at first after a 409", async () => {
    const { cells, storage } = goatHostWith409();
    let doc = sampleDoc();
    const sync = new DocSync(storage, {
      getDoc: () => doc, adopt: (next) => { doc = next; }, onStatus: () => {}, onConflict: () => {},
    });
    await sync.load();
    sync.start();
    await sync.flush();
    const key = FRAME_PREFIX + "hero";
    await storage.set(key, serializeFrame(apply(doc, [{ op: "update_text", nodeId: "title", text: "Remote" }]), "hero")!);
    doc = apply(doc, [{ op: "update_text", nodeId: "title", text: "Local" }]);
    const read = storage.getWithRev;
    storage.getWithRev = async (id) => {
      if (id !== key) return read(id);
      storage.getWithRev = read;
      throw new Error("storage_timeout");
    };
    await sync.flush();
    await sync.flush();
    expect([...cells.keys()].filter((id) => id.startsWith(CONFLICT_PREFIX))).toEqual([]);
    expect(doc.nodes.title?.text).toBe("Local");
    expect(cells.get(key)?.value).toContain("Local");
    sync.stop();
  });

  it("keeps the only draft when Undo races the final marker write and storage stops accepting writes", async () => {
    const storage = memoryStorage();
    const base = sampleDoc();
    const payload = serializeFrame(base, "hero")!.replace("Hello", "Draft in flight");
    const key = "conflict/canvas/frame/hero/45";
    await storage.set(key, payload);
    const result = await restoreConflictCopy(storage, base, key, { dismiss: false });
    await storage.set(FRAME_PREFIX + result.frameId, serializeFrame(result.doc, result.frameId)!);
    let doc = result.doc;
    const write = storage.set;
    storage.set = async (id, value, options) => {
      if (id === restoreMarkerKey(key) && options?.expectedRev === 1) {
        doc = base;
        throw new Error("rate_limited");
      }
      return write(id, value, options);
    };
    await expect(completeRestore(storage, result, () => doc)).rejects.toThrow("rate_limited");
    expect(await storage.getWithRev(key)).toBeNull();
    expect((await storage.getWithRev(restoreMarkerKey(key)))?.value).toBe(payload);
    expect(await listConflictCopies(storage, "hero", result.doc)).toMatchObject([{ copyKey: key }]);
    expect((await restoreConflictCopy(storage, result.doc, key, { dismiss: false })).frameId).toBe(result.frameId);
  });

  it("retains a pending copy and the latest 20 confirmed restores, and never hides a changed destination", async () => {
    const storage = memoryStorage();
    let doc = sampleDoc();
    const payload = serializeFrame(doc, "hero")!;
    const prefix = "conflict/canvas/frame/hero/";
    const pending = prefix + 0;
    await storage.set(restoreMarkerKey(pending), payload);
    let lastId = "";
    for (let n = 1; n <= 21; n++) {
      const key = prefix + n;
      await storage.set(key, payload);
      const result = await restoreConflictCopy(storage, doc, key, { dismiss: false });
      doc = result.doc;
      lastId = result.frameId;
      await storage.set(FRAME_PREFIX + lastId, serializeFrame(doc, lastId)!);
      await completeRestore(storage, result, () => doc);
    }
    expect(await storage.keys("conflict-restore/")).toHaveLength(21);
    expect(await storage.getWithRev(restoreMarkerKey(prefix + 1))).toBeNull();
    const visible = async () => (await listConflictCopies(storage, "hero", doc)).map((copy) => copy.copyKey);
    expect(await visible()).toEqual([pending]);
    doc = apply(doc, [{ op: "rename", nodeId: lastId, name: "Changed after restore" }]);
    expect(await visible()).toEqual([prefix + 21, pending]);
    await dismissConflictCopy(storage, prefix + 21);
    expect(await visible()).toEqual([pending]);
  });

  it("supports replace restore mode, explicit dismiss, and rejects non-conflict keys", async () => {
    const cells = new MemoryCells();
    const storage = memoryStorage(cells, "test");
    const base = sampleDoc();
    const older = apply(base, [{ op: "update_text", nodeId: "title", text: "Older copy" }]);
    const newer = apply(base, [{ op: "update_text", nodeId: "title", text: "Newer copy" }]);
    const key1 = `${CONFLICT_PREFIX}${FRAME_PREFIX}hero/1000`;
    const key2 = `${CONFLICT_PREFIX}${FRAME_PREFIX}hero/2000`;
    await storage.set(key1, serializeFrame(older, "hero")!);
    await storage.set(key2, serializeFrame(newer, "hero")!);

    expect(parseConflictKey(key2)).toEqual({ copyKey: key2, sourceKey: "canvas/frame/hero", frameId: "hero", timestamp: 2000 });
    expect(parseConflictKey("canvas/frame/hero")).toBeNull();

    const copies = await listConflictCopies(storage);
    expect(copies.map((c) => c.timestamp)).toEqual([2000, 1000]);

    // Dismiss one copy explicitly.
    expect(await dismissConflictCopy(storage, key1)).toBe(true);
    expect(await listConflictCopies(storage)).toHaveLength(1);

    // Replace mode overwrites the target frame cleanly and keeps copy when dismiss: false.
    const replaced = await restoreConflictCopy(storage, base, key2, { mode: "replace", dismiss: false });
    expect(replaced.frameId).toBe("hero");
    expect(replaced.dismissed).toBe(false);
    expect(replaced.doc.nodes.title?.text).toBe("Newer copy");
    expect(treeProblems(replaced.doc)).toEqual([]);
    expect(await listConflictCopies(storage)).toHaveLength(1);

    // Security guard: refuses operating outside canonical conflict/<sourceKey>/<ms> keys.
    await expect(dismissConflictCopy(storage, "canvas/frame/hero")).rejects.toThrow("invalid_conflict_key");
    await expect(dismissConflictCopy(storage, "conflict/")).rejects.toThrow("invalid_conflict_key");
    await expect(dismissConflictCopy(storage, "conflict/arbitrary")).rejects.toThrow("invalid_conflict_key");
    await expect(dismissConflictCopy(storage, "conflict/canvas\\frame/1")).rejects.toThrow("invalid_conflict_key");
    await expect(restoreConflictCopy(storage, base, "conflict/../canvas/frame/hero/1")).rejects.toThrow("invalid_conflict_key");

    // Cross-frame collision guard: replace mode must not corrupt another artboard that now holds a moved layer ID.
    const movedDoc = apply(base, [{ op: "move", nodeId: "title", parentId: "side" }]);
    const safeReplaced = await restoreConflictCopy(storage, movedDoc, key2, { mode: "replace", dismiss: false });
    expect(treeProblems(safeReplaced.doc)).toEqual([]);
    expect(safeReplaced.doc.nodes.title?.parentId).toBe("side");
    expect(safeReplaced.doc.frames.side).toBeDefined();
    const heroTexts = Object.values(safeReplaced.doc.nodes)
      .filter((n) => n.parentId === "hero")
      .map((n) => n.text);
    expect(heroTexts).toContain("Newer copy");
  });
});

describe("OfflineWriteQueue", () => {
  it("coalesces per key, enforces max bound, replays queued writes, and captures HTTP 409 conflicts", async () => {
    const { storage } = goatHostWith409();
    const queue = new OfflineWriteQueue(3);

    queue.enqueue("canvas/frame/a", "v1", { expectedRev: 0 });
    queue.enqueue("canvas/frame/a", "v2"); // coalesces into key a, preserving expectedRev: 0
    queue.enqueue("canvas/frame/b", "b1", { expectedRev: 0 });
    queue.enqueue("canvas/frame/c", "c1", { expectedRev: 0 });
    queue.enqueue("canvas/frame/d", "d1", { expectedRev: 0 }); // evicts oldest ("a")

    expect(queue.size).toBe(3);
    expect(queue.evicted).toBe(1);
    expect(queue.pendingKeys()).toEqual(["canvas/frame/b", "canvas/frame/c", "canvas/frame/d"]);

    // Pre-populate key c on host so replaying c hits HTTP 409 with keepConflict: true.
    await storage.set("canvas/frame/c", "remote-c", { expectedRev: 0 });

    const outcome = await queue.replay(storage);
    expect(outcome.applied).toBe(2);
    expect(outcome.failed).toEqual([]);
    expect(outcome.remaining).toBe(0);
    expect(outcome.conflicts).toHaveLength(1);
    expect(outcome.conflicts[0]?.key).toBe("canvas/frame/c");
    expect(outcome.conflicts[0]?.conflictKey).toMatch(/^conflict\/canvas\/frame\/c\/\d+$/);

    expect((await storage.getWithRev("canvas/frame/b"))?.value).toBe("b1");
    expect((await storage.getWithRev("canvas/frame/d"))?.value).toBe("d1");
    expect((await storage.getWithRev("canvas/frame/c"))?.value).toBe("remote-c");
    expect((await storage.getWithRev(outcome.conflicts[0]!.conflictKey!))?.value).toBe("c1");
  });

  it("retains transient failures in queue for a later replay when connectivity returns", async () => {
    const cells = new MemoryCells();
    const base = memoryStorage(cells, "offline");
    let offline = true;
    const flaky = {
      ...base,
      set: (...args: Parameters<typeof base.set>) => (offline ? Promise.reject(new Error("storage_timeout")) : base.set(...args)),
    };
    const queue = new OfflineWriteQueue(8);
    queue.enqueue("canvas/frame/hero", "draft-1", { expectedRev: 0 });

    const first = await queue.replay(flaky);
    expect(first).toEqual({ applied: 0, conflicts: [], failed: [{ key: "canvas/frame/hero", code: "storage_timeout" }], remaining: 1 });
    expect(queue.size).toBe(1);

    offline = false;
    const second = await queue.replay(flaky);
    expect(second).toEqual({ applied: 1, conflicts: [], failed: [], remaining: 0 });
    expect((await base.getWithRev("canvas/frame/hero"))?.value).toBe("draft-1");
  });
});
