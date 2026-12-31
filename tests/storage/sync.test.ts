import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addComment, replyToComment } from "../../src/core/comments.ts";
import { addPage, createDoc, renamePage } from "../../src/core/pages.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { type ConflictNotice, DocSync, type SaveStatus } from "../../src/storage/sync.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

class Client {
  doc: CanvasDoc = createDoc();
  adopted: string[][] = [];
  conflicts: ConflictNotice[] = [];
  statuses: SaveStatus[] = [];
  readonly sync: DocSync;
  readonly storage: CanvasStorage;
  constructor(cells: MemoryCells, name: string, change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage) {
    this.storage = change(memoryStorage(cells, name));
    this.sync = new DocSync(this.storage, {
      getDoc: () => this.doc,
      adopt: (doc, changed) => {
        this.doc = doc;
        this.adopted.push([...changed]);
      },
      onStatus: (status) => this.statuses.push(status),
      onConflict: (notice) => this.conflicts.push(notice),
    });
  }
  async open(seed?: CanvasDoc): Promise<this> {
    const { doc, empty } = await this.sync.load();
    this.doc = empty && seed ? seed : doc;
    this.sync.start();
    await this.sync.flush();
    return this;
  }
  edit(ops: LayerPatchOp[]): void {
    this.doc = apply(this.doc, ops);
    this.sync.noteChange();
  }
}

const text = (id: string, value: string): LayerPatchOp => ({ op: "update_text", nodeId: id, text: value });
const settle = () => vi.advanceTimersByTimeAsync(400);
const copies = (cells: MemoryCells) => [...cells.cells].filter(([key, cell]) => key.startsWith("conflict/") && cell.value !== null);

describe("DocSync", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("restores the document after a reload and writes only what changed", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const writes = vi.spyOn(one.storage, "set");
    one.edit([text("title", "Saved")]);
    await settle();
    expect(writes.mock.calls.map(([key]) => key)).toEqual(["canvas/frame/hero"]);
    expect(one.statuses.at(-1)).toEqual({ state: "saved" });
    const again = await new Client(cells, "again").open();
    expect(again.doc).toEqual(one.doc);
  });

  it("shows another client's edit, names the changed layers and ignores its own echo", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    one.edit([text("a", "Remote")]);
    await settle();
    expect(two.doc.nodes.a!.text).toBe("Remote");
    expect(two.adopted).toEqual([["a"]]);
    expect(one.adopted).toEqual([]);
    expect(two.doc.nodes.b).toEqual(one.doc.nodes.b);
    expect(copies(cells)).toEqual([]);
  });

  it("keeps the local version as a conflict copy and takes the remote one", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    two.edit([text("title", "Mine")]);
    one.edit([text("title", "Theirs")]);
    await one.sync.flush();
    await settle();
    await settle();
    expect(two.doc.nodes.title!.text).toBe("Theirs");
    expect(one.doc.nodes.title!.text).toBe("Theirs");
    expect(copies(cells)).toHaveLength(1);
    const [key, cell] = copies(cells)[0]!;
    expect(key).toMatch(/^conflict\/canvas\/frame\/hero\/\d+$/);
    expect(cell.value).toContain("Mine");
    expect(two.conflicts).toEqual([{ frameId: "hero", name: "Hero", copyKey: key }]);
    // An agent that read the local rev must not be able to patch the adopted content with it.
    expect(two.doc.frames.hero!.rev).toBeGreaterThan(one.doc.frames.hero!.rev);
  });

  it("does not lose a layer that moved between artboards when the target is in conflict", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    two.edit([{ op: "move", nodeId: "title", parentId: "side" }]);
    one.edit([{ op: "insert", parentId: "side", node: { id: "remote", tag: "p", text: "R" } }]);
    await one.sync.flush();
    for (let i = 0; i < 4; i += 1) await settle();
    for (const { doc } of [one, two, await new Client(cells, "three").open()]) {
      expect(doc.nodes.title?.parentId).toBe("hero");
      expect(doc.nodes.remote).toBeDefined();
      expect(treeProblems(doc)).toEqual([]);
    }
  });

  it("deletes artboards for everyone, and an edit made elsewhere survives a delete", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    one.edit([{ op: "delete", nodeId: "side" }]);
    await settle();
    expect(two.doc.frames.side).toBeUndefined();
    expect(cells.cells.get("canvas/frame/side")!.value).toBeNull();
    one.edit([{ op: "delete", nodeId: "hero" }]);
    two.edit([text("title", "Still needed")]);
    await two.sync.flush();
    for (let i = 0; i < 4; i += 1) await settle();
    expect(one.doc.nodes.title?.text).toBe("Still needed");
    expect(two.doc.nodes.title?.text).toBe("Still needed");
  });

  it("finishes a delete that was cut short, and leaves an unreadable artboard alone", async () => {
    const cells = new MemoryCells();
    await new Client(cells, "one").open(sampleDoc());
    const index = JSON.parse(cells.cells.get("canvas/index")!.value!);
    cells.cells.set("canvas/index", { rev: 9, value: JSON.stringify({ ...index, deletedFrames: ["side"] }) });
    cells.cells.set("canvas/frame/hero", { rev: 5, value: "{broken" });
    const client = new Client(cells, "two");
    const { problems, doc } = await client.sync.load();
    expect(problems).toHaveLength(1);
    client.doc = doc;
    client.sync.start();
    client.doc = apply(client.doc, [{ op: "insert", parentId: "page-1", node: { id: "extra", tag: "div" } }]);
    await client.sync.flush();
    expect(cells.cells.get("canvas/frame/side")!.value).toBeNull();
    expect(cells.cells.get("canvas/frame/hero")).toEqual({ rev: 5, value: "{broken" });
    expect(JSON.parse(cells.cells.get("canvas/index")!.value!).pages[0].frameIds).toContain("hero");
  });

  it("merges pages and comment threads that two people changed at once", async () => {
    const cells = new MemoryCells();
    const start = addComment(sampleDoc(), { pageId: "page-1", nodeId: "title" }, "JUN", "First", 1);
    const one = await new Client(cells, "one").open(start.doc);
    const two = await new Client(cells, "two").open();
    one.doc = renamePage(replyToComment(one.doc, start.comment.id, "A", "From one", 2), "page-1", "Landing");
    two.doc = addPage(replyToComment(two.doc, start.comment.id, "B", "From two", 3), "Second").doc;
    one.sync.noteChange();
    two.sync.noteChange();
    for (let i = 0; i < 6; i += 1) await settle();
    for (const { doc } of [one, two]) {
      expect(doc.pages.map((page) => page.name)).toEqual(["Landing", "Second"]);
      expect(doc.comments[start.comment.id]!.messages.map((item) => item.body)).toEqual(["First", "From one", "From two"]);
    }
  });

  it("stays below the write budget and never drops the last edit", async () => {
    const cells = new MemoryCells();
    const client = await new Client(cells, "one", (storage) => ({ ...storage, writesPerMinute: 10 })).open(sampleDoc());
    const writes = vi.spyOn(client.storage, "set");
    for (let i = 0; i < 40; i += 1) {
      client.edit([text("title", `Edit ${i}`)]);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(writes.mock.calls.length).toBeLessThanOrEqual(10);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain("Edit 39");
    expect(client.statuses.at(-1)!.state).toBe("saved");
  });

  it("says that an artboard is not saved when it is too large or the host refuses, and recovers", async () => {
    const cells = new MemoryCells();
    let failing = false;
    const client = await new Client(cells, "one", (storage) => ({
      ...storage, maxValueBytes: 3000,
      set: (...args) => (failing ? Promise.reject(new Error("rate_limited")) : storage.set(...args)),
    })).open(sampleDoc());
    client.edit([text("title", "x".repeat(4000)), text("a", "y")]);
    await settle();
    expect(client.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringContaining("too large") });
    failing = true;
    client.edit([text("title", "small")]);
    await settle();
    expect(client.statuses.at(-1)!.state).toBe("error");
    failing = false;
    await vi.advanceTimersByTimeAsync(6000);
    expect(client.statuses.at(-1)).toEqual({ state: "saved" });
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain("small");
  });
});
