import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportCanvasFile, parseCanvasFile } from "../../src/core/codegen.ts";
import { decodeDoc, encodeDoc } from "../../mcp-server/fileHost.ts";
import { addComment, replyToComment } from "../../src/core/comments.ts";
import { addPage, createDoc, deletePage, renamePage } from "../../src/core/pages.ts";
import { serializeFrame } from "../../src/core/records.ts";
import { read } from "../../src/core/versions.ts";
import { resolveStyleTokens, resolveTokenValue } from "../../src/core/tokens.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { goatStorage } from "../../src/storage/goat.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { type ConflictNotice, DocSync, type SaveStatus } from "../../src/storage/sync.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

class Client {
  doc: CanvasDoc = createDoc();
  adopted: string[][] = [];
  conflicts: ConflictNotice[] = [];
  /** Values of others that an edit of this client came before. */
  replaced: unknown[] = [];
  statuses: SaveStatus[] = [];
  readonly sync: DocSync;
  readonly storage: CanvasStorage;
  constructor(cells: MemoryCells, name: string, change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage) {
    this.storage = change(memoryStorage(cells, name));
    this.sync = new DocSync(this.storage, {
      getDoc: () => this.doc,
      adopt: (doc, changed, replaced) => {
        for (const { theirs, fields } of replaced ?? []) this.replaced.push(...fields.map((field) => read(theirs, field)));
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

function withBrand(doc: CanvasDoc, name: string, extra: Record<string, string> = {}) {
  return apply({ ...doc, tokens: { ...extra, [name]: "#165abc", accent: "$" + name } }, [
    { op: "update_style", nodeId: "title", styles: { color: "$" + name } },
    { op: "update_style", nodeId: "side", styles: { "background-color": "$" + name } },
  ]);
}

describe("DocSync", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("propagates a master across frame keys, preserving the local override without watcher writes", async () => {
    const cells = new MemoryCells();
    const writer = await new Client(cells, "writer").open(sampleDoc());
    const watcher = await new Client(cells, "watcher").open();
    const echoes = vi.spyOn(watcher.storage, "set");
    writer.edit([
      { op: "create_component", nodeId: "row" },
      { op: "instantiate_component", nodeId: "row", parentId: "side" },
    ]);
    await settle();
    const id = writer.doc.nodes.side!.children[0]!;
    const [a, b] = watcher.doc.nodes[id]!.children;
    expect(watcher.doc.nodes[id]!.instanceOf).toBe("row");
    writer.edit([text(a!, "Only here")]);
    await settle();
    const saves = vi.spyOn(writer.storage, "set");
    writer.edit([text("a", "Master"), text("b", "Everywhere"), { op: "set_link", nodeId: "a", linkToArtboardId: "side", transition: "slide" }]);
    await settle();
    expect(saves.mock.calls.map(([key]) => key).sort()).toEqual(["canvas/frame/hero", "canvas/frame/side"]);
    for (const [, , options] of saves.mock.calls) expect(options!.expectedRev).toBeGreaterThan(0);
    const fresh = await new Client(cells, "fresh").open();
    for (const client of [watcher, fresh]) {
      expect(client.doc.nodes[a!]).toMatchObject({ text: "Only here", sourceId: "a", overrides: ["text"], linkToArtboardId: "side", transition: "slide" });
      expect(client.doc.nodes[b!]!.text).toBe("Everywhere");
      expect(client.doc.nodes.a!.text).toBe("Master");
      expect(treeProblems(client.doc)).toEqual([]);
    }
    await vi.advanceTimersByTimeAsync(61_000);
    expect(echoes).not.toHaveBeenCalled();
    expect(copies(cells)).toEqual([]);
  });

  it("restores the document after a reload and writes only what changed", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const writes = vi.spyOn(one.storage, "set");
    one.edit([text("title", "Saved")]);
    await settle();
    expect(writes.mock.calls.map(([key]) => key)).toEqual(["canvas/frame/hero"]);
    expect(one.statuses.at(-1)).toEqual({ state: "saved" });
    const again = await new Client(cells, "again").open();
    expect({ ...again.doc, author: undefined }).toEqual({ ...one.doc, author: undefined });
  });

  it("saves token-only edits, merges disjoint changes and clears tokens in live and reloaded documents", async () => {
    const cells = new MemoryCells();
    const a = await new Client(cells, "a").open(sampleDoc());
    const b = await new Client(cells, "b").open();
    a.doc = { ...a.doc, tokens: { brand: "#165abc" } };
    b.doc = { ...b.doc, tokens: { inset: "4px" } };
    await a.sync.flush();
    await b.sync.flush();
    await settle();
    const both = { brand: "#165abc", inset: "4px" };
    expect(a.doc.tokens).toEqual(both);
    expect(decodeDoc(encodeDoc(a.doc)).tokens).toEqual(both);
    expect((await new Client(cells, "reload").open()).doc.tokens).toEqual(both);
    b.doc = { ...b.doc, tokens: undefined };
    b.sync.noteChange();
    await settle();
    expect(a.doc.tokens).toBeUndefined();
    expect((await new Client(cells, "fresh").open()).doc.tokens).toBeUndefined();
  });

  it("keeps both artboards readable at every write of a rename, undo and redo", async () => {
    const cells = new MemoryCells();
    const writer = await new Client(cells, "writer").open(withBrand(sampleDoc(), "brand"));
    const write = writer.storage.set;
    const snapshots: CanvasDoc[] = [];
    vi.spyOn(writer.storage, "set").mockImplementation(async (...args) => {
      const result = await write(...args);
      const reader = new Client(cells, "reader");
      snapshots.push((await reader.sync.load()).doc);
      reader.sync.stop();
      return result;
    });
    for (const name of ["ink", "brand", "ink"]) {
      writer.doc = withBrand(writer.doc, name);
      await writer.sync.flush();
      expect(snapshots.at(-1)!.tokens).toEqual({ [name]: "#165abc", accent: "$" + name });
      for (const doc of snapshots) {
        expect(resolveStyleTokens(doc.nodes.title!.styles, doc.tokens).color).toBe("#165abc");
        expect(resolveStyleTokens(doc.nodes.side!.styles, doc.tokens)["background-color"]).toBe("#165abc");
        expect(resolveStyleTokens({ color: "$accent" }, doc.tokens).color).toBe("#165abc");
      }
      expect(snapshots.splice(0)).toHaveLength(4);
      expect(writer.statuses.at(-1)).toEqual({ state: "saved" });
    }
  });

  it.each(["count", "bytes"])("refuses an unsafe intermediate token index at the %s limit and retries after edits", async (limit) => {
    const cells = new MemoryCells();
    const extra = Object.fromEntries(Array.from({ length: limit === "count" ? 998 : 200 }, (_, i) => ["t" + i, "10px"]));
    const seed = await new Client(cells, "seed").open(withBrand(sampleDoc(), "brand", extra));
    seed.sync.stop();
    const size = cells.cells.get("canvas/index")!.value!.length;
    const writer = await new Client(cells, "writer", (store) => ({
      ...store, maxValueBytes: limit === "count" ? Infinity : size,
    })).open();
    const writes = vi.spyOn(writer.storage, "set");
    writer.doc = withBrand(writer.doc, "ink", extra);
    await writer.sync.flush();
    expect(writer.statuses.at(-1)?.state).toBe("error");
    expect(writes).not.toHaveBeenCalled();
    writer.doc = withBrand(writer.doc, "ink");
    await writer.sync.flush();
    expect(writer.statuses.at(-1)).toEqual({ state: "saved" });
    const fresh = await new Client(cells, "fresh").open();
    expect(fresh.doc.tokens).toEqual({ ink: "#165abc", accent: "$ink" });
    expect(fresh.doc.nodes.title!.styles.color).toBe("$ink");
  });

  it.each(["brand", "ink"])("retains a competing edit to %s during rename and accepts it after undo", async (name) => {
    const cells = new MemoryCells();
    const writer = await new Client(cells, "writer").open(withBrand(sampleDoc(), "brand"));
    const other = await new Client(cells, "other").open();
    const before = writer.doc;
    writer.doc = withBrand(before, "ink");
    other.doc = { ...other.doc, tokens: { ...other.doc.tokens, [name]: "#654321" } };
    await other.sync.flush();
    await writer.sync.flush();
    expect(writer.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringMatching(/token/i) });
    const reader = await new Client(cells, "reader").open();
    expect(reader.doc.tokens?.[name]).toBe("#654321");
    expect(reader.doc.nodes.title!.styles.color).toBe("$brand");
    expect(writer.doc.nodes.title!.styles.color).toBe("$ink");
    writer.doc = before;
    writer.sync.noteChange();
    await settle();
    expect(writer.doc.tokens?.[name]).toBe("#654321");
    expect(writer.statuses.at(-1)).toEqual({ state: "saved" });
  });

  it("keeps the original name for a stored artboard that cannot be replaced until retry", async () => {
    const cells = new MemoryCells();
    const writer = await new Client(cells, "writer").open(withBrand(sampleDoc(), "brand"));
    const write = writer.storage.set;
    const failed = vi.spyOn(writer.storage, "set").mockImplementation((key, value, options) =>
      key === "canvas/frame/side" ? Promise.reject(new Error("value_too_large")) : write(key, value, options));
    writer.doc = withBrand(writer.doc, "ink");
    await writer.sync.flush();
    expect(writer.statuses.at(-1)?.state).toBe("error");
    const stopped = await new Client(cells, "stopped").open();
    expect(stopped.doc.nodes.title!.styles.color).toBe("$ink");
    expect(stopped.doc.nodes.side!.styles["background-color"]).toBe("$brand");
    expect(stopped.doc.tokens).toEqual({ brand: "#165abc", ink: "#165abc", accent: "$ink" });
    failed.mockRestore();
    writer.edit([{ op: "rename", nodeId: "side", name: "Sidebar" }]);
    await writer.sync.flush();
    expect(writer.statuses.at(-1)?.state).toBe("saved");
    const fresh = await new Client(cells, "fresh").open();
    expect(fresh.doc.nodes.side!.styles["background-color"]).toBe("$ink");
    expect(fresh.doc.tokens).toEqual({ ink: "#165abc", accent: "$ink" });
  });

  it("keeps a token used by the surviving remote artboard after a rename conflict", async () => {
    const cells = new MemoryCells();
    const writer = await new Client(cells, "writer").open(withBrand(sampleDoc(), "brand"));
    const other = await new Client(cells, "other").open();
    writer.doc = apply(withBrand(writer.doc, "ink"), [{ op: "rename", nodeId: "title", name: "Mine" }]);
    other.edit([text("title", "Theirs")]);
    await other.sync.flush();
    await writer.sync.flush();
    await settle();
    expect(writer.conflicts[0]?.frameId).toBe("hero");
    const fresh = await new Client(cells, "fresh").open();
    for (const client of [writer, other, fresh]) {
      expect(client.doc.nodes.title!.text).toBe("Theirs");
      expect(resolveStyleTokens(client.doc.nodes.title!.styles, client.doc.tokens).color).toBe("#165abc");
      expect(resolveStyleTokens(client.doc.nodes.side!.styles, client.doc.tokens)["background-color"]).toBe("#165abc");
    }
  });

  it.each(["rename", "alias"])("keeps concurrent aliases resolvable when %s saves first", async (first) => {
    const cells = new MemoryCells();
    const a = await new Client(cells, "a").open(withBrand(sampleDoc(), "brand"));
    const b = await new Client(cells, "b").open();
    const watcher = await new Client(cells, "watcher").open();
    const echoes = vi.spyOn(watcher.storage, "set");
    a.doc = withBrand(a.doc, "ink");
    b.doc = { ...b.doc, tokens: { ...b.doc.tokens, surface: "$brand", button: "$surface" } };
    for (const client of first === "rename" ? [a, b] : [b, a]) await client.sync.flush();
    await settle();
    const fresh = await new Client(cells, "fresh").open();
    for (const client of [a, b, watcher, fresh]) {
      expect(resolveTokenValue("$button", client.doc.tokens)).toBe("#165abc");
      expect(resolveTokenValue("$ink", client.doc.tokens)).toBe("#165abc");
      expect(client.doc.nodes.title!.styles.color).toBe("$ink");
      expect(client.statuses.at(-1)).toMatchObject({ state: "saved" });
    }
    expect(echoes).not.toHaveBeenCalled();
  });

  it("refuses a merged alias cycle before it reaches the stored index", async () => {
    const cells = new MemoryCells();
    const a = await new Client(cells, "a").open({ ...sampleDoc(), tokens: { a: "#123", b: "#456" } });
    const b = await new Client(cells, "b").open();
    a.doc = { ...a.doc, tokens: { a: "$b", b: "#456" } };
    b.doc = { ...b.doc, tokens: { a: "#123", b: "$a" } };
    await a.sync.flush();
    await b.sync.flush();
    expect(b.statuses.at(-1)?.state).toBe("error");
    const fresh = await new Client(cells, "fresh").open();
    expect(fresh.doc.tokens).toEqual({ a: "$b", b: "#456" });
  });

  it("refuses oversized files and stored indexes before any truncated save", async () => {
    const doc = sampleDoc();
    const tokens = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => ["t" + i, "1px"]));
    const index = JSON.stringify({ v: 1, pages: doc.pages, tokens });
    const cells = new MemoryCells();
    cells.cells.set("canvas/index", { value: index, rev: 1 });
    await expect(new Client(cells, "a").open()).rejects.toThrow(/tokens/);
    expect(cells.cells.get("canvas/index")).toEqual({ value: index, rev: 1 });
    expect(() => decodeDoc(JSON.stringify({ ...JSON.parse(encodeDoc(doc)), index }))).toThrow(/tokens/);
    expect(() => exportCanvasFile({ ...doc, tokens })).toThrow(/tokens/);
    const file = JSON.parse(exportCanvasFile(doc));
    expect(parseCanvasFile(JSON.stringify({ ...file, tokens })).doc).toBeNull();
    expect(parseCanvasFile(JSON.stringify({ ...file, index: JSON.parse(index) })).doc).toBeNull();
  });

  it("keeps all 1,001 tokens visible and reports a refused merge until the excess is removed", async () => {
    const cells = new MemoryCells();
    const base = Object.fromEntries(Array.from({ length: 999 }, (_, i) => ["t" + i, "2px"]));
    const a = await new Client(cells, "a").open({ ...sampleDoc(), tokens: base });
    const b = await new Client(cells, "b").open();
    a.doc = { ...a.doc, tokens: { ...base, one: "1px" } };
    b.doc = { ...b.doc, tokens: { ...base, two: "2px" } };
    await a.sync.flush();
    await b.sync.flush();
    await settle();
    expect(Object.keys(b.doc.tokens!)).toHaveLength(1001);
    expect(b.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringContaining("1,000") });
    const { t0: _removed, ...tokens } = b.doc.tokens!;
    b.doc = { ...b.doc, tokens };
    await b.sync.flush();
    expect(b.statuses.at(-1)).toEqual({ state: "saved" });
    expect((await new Client(cells, "fresh").open()).doc.tokens).toEqual(tokens);
  });

  it("shows another client's edit, names the changed layers and ignores its own echo", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    one.edit([text("a", "Remote")]);
    await settle();
    expect(two.doc.nodes.a!.text).toBe("Remote");
    expect(two.adopted.flat()).toEqual(["a"]);
    expect(one.adopted.flat()).toEqual([]);
    expect(two.doc.nodes.b).toEqual(one.doc.nodes.b);
    expect(copies(cells)).toEqual([]);
  });

  it("keeps the local version as a conflict copy and takes the remote one", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    two.edit([{ op: "rename", nodeId: "title", name: "Mine" }]);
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
    expect(two.conflicts).toEqual([{ frameId: "hero", name: "Hero", copyKey: key, copyRev: cell.rev }]);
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
    cells.cells.set("canvas/index", { rev: 9, value: JSON.stringify({ ...index, deletedFrames: ["side"], deletedAt: { side: cells.cells.get("canvas/frame/side")!.rev } }) });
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

  it.each([["one artboard", 1], ["six artboards at once", 6]])("stores steady work on %s within 5 seconds and inside its share of the host's 240 writes a minute", async (_what, boards) => {
    const cells = new MemoryCells();
    const { writesPerMinute, saveDelayMs } = goatStorage({} as GoatStorage);
    const client = await new Client(cells, "one", (storage) => ({ ...storage, writesPerMinute, saveDelayMs })).open(sampleDoc());
    const ids = Array.from({ length: boards }, (_, i) => "board-" + i);
    client.edit(ids.map((id) => ({ op: "insert", parentId: "page-1", node: { id, tag: "div", name: "0", styles: { width: 300, height: 400 } } })));
    await vi.advanceTimersByTimeAsync(61_000);
    const writes = vi.spyOn(client.storage, "set");
    let worst = 0;
    let since = 0;
    for (let tick = 0; tick < 900; tick += 1) {
      if (tick % 10 === 0) {
        client.edit(ids.map((nodeId) => ({ op: "rename", nodeId, name: String(tick) })));
        since ||= Date.now();
      }
      await vi.advanceTimersByTimeAsync(100);
      if (client.statuses.at(-1)!.state === "saved") since = 0;
      if (since) worst = Math.max(worst, Date.now() - since);
    }
    expect(worst).toBeLessThanOrEqual(5000);
    expect(writes.mock.calls.length).toBeLessThanOrEqual(180);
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

  it("keeps a layer that moved out of a busy artboard, for the person who only watches", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    for (const value of ["1", "2", "3"]) one.edit([text("a", value)]);
    await settle();
    one.edit([{ op: "move", nodeId: "title", parentId: "side" }]);
    await settle();
    expect(two.doc.nodes.title?.parentId).toBe("side");
    two.edit([{ op: "rename", nodeId: "side", name: "Still here" }]);
    await settle();
    for (const { doc } of [one, two, await new Client(cells, "three").open()]) {
      expect(doc.nodes.title?.parentId).toBe("side");
      expect(treeProblems(doc)).toEqual([]);
    }
  });

  it("survives a stop after any single write while two artboards swap layers", async () => {
    for (let stopAfter = 1; stopAfter <= 4; stopAfter += 1) {
      const cells = new MemoryCells();
      const setup = await new Client(cells, "setup").open(apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "other", tag: "p", text: "O" } }]));
      setup.sync.stop();
      let left = stopAfter;
      const one = await new Client(cells, "one", (storage) => ({ ...storage, set: (...args) => (left-- > 0 ? storage.set(...args) : new Promise(() => {})) })).open();
      one.edit([{ op: "move", nodeId: "title", parentId: "side" }, { op: "move", nodeId: "other", parentId: "hero" }]);
      await settle();
      const { doc } = await new Client(cells, "after").open();
      expect(doc.nodes.title, `title, stopped after ${stopAfter}`).toBeDefined();
      expect(doc.nodes.other, `other, stopped after ${stopAfter}`).toBeDefined();
      expect(treeProblems(doc)).toEqual([]);
    }
  });

  it("never calls an edit saved that was made while an unclear write was looked up", async () => {
    const cells = new MemoryCells();
    let lose = false;
    let onLookup = () => {};
    const client = await new Client(cells, "one", (storage) => ({
      ...storage,
      set: async (...args) => {
        const result = await storage.set(...args);
        if (lose) {
          lose = false;
          throw new Error("storage_timeout");
        }
        return result;
      },
      getWithRev: async (key) => {
        const value = await storage.getWithRev(key);
        onLookup();
        return value;
      },
    })).open(sampleDoc());
    lose = true;
    client.edit([text("title", "first")]);
    await settle();
    onLookup = () => {
      onLookup = () => {};
      client.edit([text("title", "newest")]);
    };
    await vi.advanceTimersByTimeAsync(12_000);
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain("newest");
    lose = true;
    client.edit([text("title", "second")]);
    await settle();
    client.edit([text("title", "third")]);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(client.doc.nodes.title!.text).toBe("third");
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain("third");
    expect(client.conflicts).toEqual([]);
    expect(copies(cells)).toEqual([]);
  });

  it("frees space by deleting first, and one full or oversized artboard does not block the rest", async () => {
    const cells = new MemoryCells();
    const client = await new Client(cells, "one", (storage) => ({
      ...storage, maxValueBytes: 3000,
      set: (key, value, options) => (value.includes("BIG") && cells.cells.get("canvas/frame/side")?.value ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)),
    })).open(sampleDoc());
    client.edit([text("title", "BIG"), { op: "insert", parentId: "page-1", node: { id: "extra", tag: "div" } }]);
    await settle();
    expect(client.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringContaining("full") });
    expect(cells.cells.get("canvas/frame/extra")?.value).toBeTruthy();
    client.edit([{ op: "delete", nodeId: "side" }]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain("BIG");
    expect(client.statuses.at(-1)).toEqual({ state: "saved" });
    client.edit([text("title", "x".repeat(4000))]);
    await settle();
    client.edit([{ op: "rename", nodeId: "extra", name: "Other" }]);
    await settle();
    expect(client.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringContaining('"Hero" is too large') });
  });

  it("offers every artboard that a conflict set aside", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    two.edit([text("a", "Mine too"), { op: "move", nodeId: "title", parentId: "side" }]);
    one.edit([{ op: "rename", nodeId: "side", name: "Theirs" }]);
    await one.sync.flush();
    for (let i = 0; i < 4; i += 1) await settle();
    expect(two.conflicts.map((notice) => notice.frameId).sort()).toEqual(["hero", "side"]);
    for (const { copyKey } of two.conflicts) expect((await two.storage.getWithRev(copyKey))?.value).toBeTruthy();
  });

  it("takes over a change that came in while it was loading, and one whose first read failed", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    let reads = 0;
    const two = new Client(cells, "two", (storage) => ({
      ...storage,
      getWithRev: async (key) => {
        const value = await storage.getWithRev(key);
        if (key === "canvas/frame/hero" && (reads += 1) === 1) {
          one.doc = apply(one.doc, [text("title", "During load")]);
          await one.sync.flush();
        }
        if (reads === 3) {
          reads += 1;
          throw new Error("storage_failed");
        }
        return value;
      },
    }));
    await two.open();
    await settle();
    expect(two.doc.nodes.title!.text).toBe("During load");
    one.edit([text("title", "Second")]);
    await settle();
    await vi.advanceTimersByTimeAsync(6000);
    expect(two.doc.nodes.title!.text).toBe("Second");
    expect(two.statuses.at(-1)).toEqual({ state: "saved" });
    expect(two.conflicts).toEqual([]);
  });

  it("lets others follow the deletion of a page without a false conflict", async () => {
    const cells = new MemoryCells();
    const start = addPage(sampleDoc(), "Second");
    const one = await new Client(cells, "one").open(apply(start.doc, [{ op: "insert", parentId: start.pageId, node: { id: "there", tag: "div" } }]));
    const two = await new Client(cells, "two").open();
    one.doc = deletePage(one.doc, start.pageId);
    one.sync.noteChange();
    for (let i = 0; i < 4; i += 1) await settle();
    expect(two.doc.frames.there).toBeUndefined();
    expect(two.doc.pages).toHaveLength(1);
    expect(two.conflicts).toEqual([]);
    expect(copies(cells)).toEqual([]);
  });

  /** Storage with GOAT's shape: a size limit that the host enforces too, and a log of every write that landed. */
  const sized = (limit: number, log: string[]) => (storage: CanvasStorage): CanvasStorage => ({
    ...storage, maxValueBytes: limit,
    set: async (key, value, options) => {
      if (value.length > limit) throw new Error("value_too_large");
      const result = await storage.set(key, value, options);
      log.push(key.replace(/\/\d{10,}$/, "/T"));
      return result;
    },
  });

  it("stops writing when a layer moved into an artboard that is too large, and keeps the layer stored", async () => {
    const cells = new MemoryCells();
    const log: string[] = [];
    const client = await new Client(cells, "one", sized(3100, log)).open(apply(sampleDoc(), [
      { op: "insert", parentId: "side", node: { id: "filler", tag: "p", text: "f".repeat(2500) } }, { op: "insert", parentId: "hero", node: { id: "big", tag: "p", text: "b".repeat(400) } },
    ]));
    log.length = 0;
    client.edit([{ op: "move", nodeId: "big", parentId: "side" }]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(log.length).toBeLessThanOrEqual(2);
    expect(client.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringContaining('"Side" is too large') });
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain('"id":"big"');
    log.length = 0;
    client.edit([{ op: "insert", parentId: "page-1", node: { id: "other", tag: "div" } }]);
    await settle();
    expect(cells.cells.get("canvas/frame/other")?.value).toBeTruthy();
    client.edit([{ op: "delete", nodeId: "hero" }]);
    await vi.advanceTimersByTimeAsync(10_000);
    const again = await new Client(cells, "again").open();
    expect(again.doc.nodes.big, "the only stored copy of the layer").toBeDefined();
    client.edit([text("filler", "short")]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.statuses.at(-1)).toEqual({ state: "saved" });
    const after = await new Client(cells, "after").open();
    expect(after.doc.nodes.big?.parentId).toBe("side");
    expect(after.doc.frames.hero).toBeUndefined();
  });

  it("writes no copies in a loop when a conflict cannot be set aside, and settles it once it can", async () => {
    const cells = new MemoryCells();
    const log: string[] = [];
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two", sized(3000, log)).open();
    two.edit([text("a", "x".repeat(4000))]);
    await settle();
    log.length = 0;
    two.edit([{ op: "move", nodeId: "title", parentId: "side" }, { op: "insert", parentId: "page-1", node: { id: "later", tag: "div" } }]);
    one.edit([{ op: "rename", nodeId: "side", name: "Theirs" }]);
    await one.sync.flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(log.filter((key) => key.startsWith("conflict/"))).toEqual([]);
    expect(cells.cells.get("canvas/frame/later")?.value).toBeTruthy();
    expect(two.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringContaining("too large") });
    expect(two.statuses.at(-1)!.detail).toContain('"Side" was also changed somewhere else');
    expect(two.doc.nodes.title!.parentId).toBe("side");
    two.edit([text("a", "short again")]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(two.conflicts.map((notice) => notice.frameId).sort()).toEqual(["hero", "side"]);
    expect(two.doc.nodes.side!.name).toBe("Theirs");
    expect(two.statuses.at(-1)).toEqual({ state: "saved" });
  });

  it("uses one conflict copy although writing it had to be tried again", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    let failures = 3;
    const two = await new Client(cells, "two", (storage) => ({
      ...storage,
      set: async (key, value, options) => {
        const result = await storage.set(key, value, options);
        if (key.startsWith("conflict/") && failures-- > 0) throw new Error("storage_timeout");
        return result;
      },
    })).open();
    two.edit([{ op: "rename", nodeId: "title", name: "Mine" }]);
    one.edit([text("title", "Theirs")]);
    await one.sync.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(copies(cells)).toHaveLength(1);
    expect(two.conflicts).toHaveLength(1);
    expect(two.doc.nodes.title!.text).toBe("Theirs");
  });

  it("never writes from a client that only watches, also while layers pass through several artboards", async () => {
    const cells = new MemoryCells();
    const start = apply(sampleDoc(), [{ op: "insert", parentId: "page-1", node: { id: "mid", tag: "div" } }, { op: "insert", parentId: "page-1", node: { id: "zed", tag: "div" } }]);
    const one = await new Client(cells, "one").open(start);
    const two = await new Client(cells, "two").open();
    const wrote: string[] = [];
    cells.listeners.add(({ key, source }) => source === "two" && wrote.push(key));
    one.edit([{ op: "move", nodeId: "row", parentId: "mid" }]);
    one.edit([{ op: "move", nodeId: "b", parentId: "zed" }]);
    await settle();
    one.edit([text("a", "typed next")]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wrote).toEqual([]);
    expect([...one.conflicts, ...two.conflicts]).toEqual([]);
    for (const { doc } of [one, two, await new Client(cells, "three").open()]) {
      expect(doc.nodes.b?.parentId).toBe("zed");
      expect(doc.nodes.row?.parentId).toBe("mid");
      expect(doc.nodes.a?.text).toBe("typed next");
    }
  });

  it("does not finish an old deletion of an artboard that an edit has brought back", async () => {
    const cells = new MemoryCells();
    const one = await new Client(cells, "one").open(sampleDoc());
    const two = await new Client(cells, "two").open();
    one.edit([{ op: "delete", nodeId: "hero" }]);
    two.edit([text("title", "Still needed")]);
    await two.sync.flush();
    await one.sync.flush();
    one.sync.stop();
    await settle();
    const three = await new Client(cells, "three").open();
    await settle();
    expect(three.doc.nodes.title?.text).toBe("Still needed");
    expect(cells.cells.get("canvas/frame/hero")!.value).toContain("Still needed");
  });

  it("keeps a layer that only the stored version of an artboard with unsaved edits still holds", async () => {
    const cells = new MemoryCells();
    const start = apply(sampleDoc(), [{ op: "insert", parentId: "page-1", node: { id: "mid", tag: "div" } }]);
    const one = await new Client(cells, "one").open(start);
    // Someone else moved `row` to `mid` without knowing `new` inside it, and then deleted `row` there.
    const moved = apply(start, [{ op: "move", nodeId: "row", parentId: "mid" }]);
    one.edit([{ op: "insert", parentId: "row", node: { id: "new", tag: "p", text: "New" } }]);
    await settle();
    const agent = memoryStorage(cells, "agent");
    await agent.set("canvas/frame/mid", serializeFrame(moved, "mid")!);
    await settle();
    expect(one.doc.nodes.row!.parentId).toBe("mid");
    one.doc = apply(one.doc, [text("title", "Unsaved")]);
    await agent.set("canvas/frame/mid", serializeFrame(apply(moved, [{ op: "delete", nodeId: "row" }]), "mid")!);
    await settle();
    one.sync.noteChange();
    await settle();
    for (const { doc } of [one, await new Client(cells, "two").open()]) {
      expect(doc.nodes.new?.text).toBe("New");
      expect(doc.nodes.title!.text).toBe("Unsaved");
    }
  });

  it("deletes nothing on load when the host has no revisions", async () => {
    const cells = new MemoryCells();
    const old = (storage: CanvasStorage): CanvasStorage => ({
      ...storage, optimistic: false,
      getWithRev: async (key) => {
        const stored = await storage.getWithRev(key);
        return stored && { ...stored, rev: 0 };
      },
      set: async (key, value) => ({ rev: (await storage.set(key, value)).rev * 0 }),
      delete: (key) => storage.delete(key),
    });
    await new Client(cells, "one", old).open(sampleDoc());
    const index = JSON.parse(cells.cells.get("canvas/index")!.value!);
    cells.cells.set("canvas/index", { rev: 9, value: JSON.stringify({ ...index, deletedFrames: ["side"], deletedAt: { side: 0 } }) });
    const two = await new Client(cells, "two", old).open();
    await settle();
    expect(two.doc.frames.side).toBeDefined();
    expect(cells.cells.get("canvas/frame/side")!.value).not.toBeNull();
  });

  const move = { op: "move", nodeId: "row", parentId: "side" } as const;
  const everywhere = async (cells: MemoryCells, clients: Client[]) => [...clients, await new Client(cells, "fresh").open()].map(({ doc }) => doc);

  it("keeps text typed into a layer while someone else moves its group to another artboard", async () => {
    // Typed before the move is known, and either not stored yet or stored just before the move is.
    for (const typedFirst of [true, false]) {
      const cells = new MemoryCells();
      const one = await new Client(cells, "one").open(sampleDoc());
      const two = await new Client(cells, "two").open();
      one.edit([text("a", "Typed by one")]);
      two.edit([move, { op: "update_style", nodeId: "a", styles: { color: "#ff0000" } }]);
      await (typedFirst ? one : two).sync.flush();
      await (typedFirst ? two : one).sync.flush();
      for (let i = 0; i < 6; i += 1) await settle();
      // Later edits of the old artboard must not take away what is only stored there.
      one.edit([text("title", "Next")]);
      two.edit([{ op: "rename", nodeId: "side", name: "Later" }]);
      for (let i = 0; i < 6; i += 1) await settle();
      for (const doc of await everywhere(cells, [one, two])) {
        expect(doc.nodes.row!.parentId, `typed first: ${typedFirst}`).toBe("side");
        expect(doc.nodes.a, `typed first: ${typedFirst}`).toMatchObject({ text: "Typed by one", styles: { color: "#ff0000" } });
      }
    }
  });

  it("keeps both texts within reach when two people change the same one while its group moves", async () => {
    for (const oneFirst of [true, false]) {
      const cells = new MemoryCells();
      const one = await new Client(cells, "one").open(sampleDoc());
      const two = await new Client(cells, "two").open();
      one.edit([text("a", "From one")]);
      two.edit([move, text("a", "From two")]);
      await (oneFirst ? one : two).sync.flush();
      await (oneFirst ? two : one).sync.flush();
      for (let i = 0; i < 6; i += 1) await settle();
      const docs = await everywhere(cells, [one, two]);
      const shown = docs[0]!.nodes.a!.text!;
      expect(["From one", "From two"]).toContain(shown);
      for (const doc of docs) expect(doc.nodes.a!.text).toBe(shown);
      const other = shown === "From one" ? "From two" : "From one";
      // The one who made the other text gets there with undo, or has it in a copy.
      const inCopy = copies(cells).some(([, cell]) => cell.value!.includes(other));
      expect(inCopy || (shown === "From one" ? one : two).replaced.includes(other), `${other} can be reached`).toBe(true);
      expect(one.conflicts.length + two.conflicts.length).toBe(inCopy ? 1 : 0);
    }
  });

  it("does not read in a loop while a save has to wait", async () => {
    for (const blocked of ["budget", "rate_limited"]) {
      const cells = new MemoryCells();
      let reads = 0;
      let tries = 0;
      let refuse = false;
      const one = await new Client(cells, "one", (storage) => ({
        ...storage, writesPerMinute: blocked === "budget" ? 8 : 24,
        getWithRev: (key) => ((reads += 1), storage.getWithRev(key)),
        set: (key, value, options) => ((tries += 1), refuse ? Promise.reject(new Error("rate_limited")) : storage.set(key, value, options)),
      })).open(sampleDoc());
      for (let i = 0; i < 8; i += 1) {
        one.edit([text("title", `Edit ${i}`)]);
        await settle();
      }
      refuse = blocked === "rate_limited";
      one.edit([text("title", "Mine")]);
      const agent = memoryStorage(cells, "agent");
      await agent.set("canvas/frame/hero", (await agent.getWithRev("canvas/frame/hero"))!.value.replace("First", "Remote"));
      reads = 0;
      tries = 0;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(reads, blocked).toBeLessThan(15);
      expect(tries, blocked).toBeLessThan(8);
      refuse = false;
      await vi.advanceTimersByTimeAsync(70_000);
      expect(one.statuses.at(-1), blocked).toEqual({ state: "saved" });
    }
  });

  it.each([["mine", 200, 1], ["theirs", 1, 200]])("goes on saving when a deletion meets a change that cannot be stored yet, if %s is shown", async (_shown, mine, theirs) => {
    // The author decides between two edits that were made at once.
    let mark = theirs;
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      (array as unknown as Uint8Array).fill(mark);
      return array;
    });
    const cells = new MemoryCells();
    const log: string[] = [];
    const one = await new Client(cells, "one").open(sampleDoc());
    mark = mine;
    const two = await new Client(cells, "two", sized(3000, log)).open();
    // Two has a text in `a` that is too large to be stored, or copied, anywhere.
    two.edit([text("a", "x".repeat(4000))]);
    two.edit([{ op: "delete", nodeId: "side" }, { op: "insert", parentId: "page-1", node: { id: "later", tag: "div" } }]);
    one.edit([{ op: "move", nodeId: "row", parentId: "side" }, text("a", "Theirs")]);
    await one.sync.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cells.cells.get("canvas/frame/later")?.value).toBeTruthy();
    expect(two.statuses.at(-1)).toMatchObject({ state: "error", detail: expect.stringMatching(/smaller|too large/) });
    expect(two.doc.nodes.a!.text, "nothing typed is taken away").toHaveLength(4000);
    two.edit([text("a", "short")]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(two.statuses.at(-1)).toEqual({ state: "saved" });
    const fresh = await new Client(cells, "fresh").open();
    expect(two.doc.nodes.a!.text).toBe(fresh.doc.nodes.a!.text);
    expect([fresh.doc.nodes.a!.text, ...copies(cells).map(([, cell]) => cell.value)].join()).toContain("short");
  });

  it("does not take many quick edits by someone who saw mine for a conflict, and still keeps mine if they did not", async () => {
    for (const saw of [true, false]) {
      const cells = new MemoryCells();
      const one = await new Client(cells, "one").open(sampleDoc());
      const two = await new Client(cells, "two").open();
      const change = async (client: Client, times: number, name: string) => {
        for (let i = 0; i < times; i += 1) {
          client.edit([{ op: "update_style", nodeId: "a", styles: { left: `${name === "one" ? 100 : i}px` } }]);
          if (i % 10 === 9) await settle();
        }
      };
      await change(one, 1, "one");
      if (saw) await settle();
      // `row` moves too, so that the two versions of `a` meet in a merge and not in a conflict of one artboard.
      two.edit([move]);
      await change(two, 25, "two");
      for (let i = 0; i < 6; i += 1) await settle();
      expect(one.doc.nodes.a!.styles.left, `saw: ${saw}`).toBe(two.doc.nodes.a!.styles.left);
      expect(one.conflicts.length, `saw: ${saw}`).toBe(saw ? 0 : 1);
      if (!saw) expect(copies(cells).some(([, cell]) => cell.value!.includes("100px"))).toBe(true);
    }
  });
});
