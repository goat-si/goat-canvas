import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASSET_PREFIX } from "../../src/storage/assets.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { copiesIn, finish, layersIn, openPage, type Page, slow, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const INDEX = "canvas/index";
const tokensIn = (cells: MemoryCells) => stored(cells, INDEX).tokens ?? {};
const patchTokens = (page: Page, ops: readonly unknown[], more: object = {}) => finish(page.call("patch_tokens", { ops, ...more }));
const patchPages = (page: Page, ops: readonly unknown[], more: object = {}) => finish(page.call("patch_pages", { ops, ...more }));
const color = (nodeId: string, value: string) => ({ op: "update_style", nodeId, styles: { color: value } });
/** Lets `fault` decide about each write before it reaches the storage. */
const withFault = (fault: (key: string, value: string | null) => string | undefined | void) => (storage: CanvasStorage): CanvasStorage => {
  const check = async (key: string, value: string | null) => {
    const code = fault(key, value);
    if (code) throw new Error(code);
  };
  return { ...storage, set: async (key, value, options) => (await check(key, value), storage.set(key, value, options)), delete: async (key, options) => (await check(key, null), storage.delete(key, options)) };
};
/** One token that layers in two artboards use. */
async function withBrand(cells: MemoryCells, change?: (storage: CanvasStorage) => CanvasStorage): Promise<Page> {
  const page = await openPage(cells, "one", change);
  expect(await patchTokens(page, [{ op: "upsert", name: "color-brand", value: "#112233" }])).toMatchObject({ ok: true });
  expect(await finish(page.patch([color("title", "$color-brand"), color("side", "$color-brand")]))).toMatchObject({ ok: true });
  return page;
}

describe("design tokens that an agent changes", () => {
  it("are stored when the answer comes", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", slow(20, 200));
    expect(await patchTokens(page, [{ op: "upsert", name: "color-brand", value: "#112233" }])).toMatchObject({ ok: true });
    expect(tokensIn(cells)).toEqual({ "color-brand": "#112233" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(page.editor.state.status.state).toBe("saved");
  });

  it("never leave a stored artboard with a name that is not in the list", async () => {
    const cells = new MemoryCells();
    const page = await withBrand(cells);
    const states: string[] = [];
    cells.listeners.add(() => {
      const names = Object.keys(tokensIn(cells));
      for (const id of ["hero", "side"]) for (const { styles } of layersIn(cells, id).values()) {
        const used = /^\$(.+)$/.exec(styles.color ?? "")?.[1];
        if (used && !names.includes(used)) states.push(id + " " + used);
      }
    });
    const answer = await patchTokens(page, [{ op: "rename", from: "color-brand", to: "color-accent" }]);
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored", side: "stored" } } });
    expect(states).toEqual([]);
    expect(tokensIn(cells)).toEqual({ "color-accent": "#112233" });
    expect(page.editor.state.doc.nodes.title!.styles.color).toBe("$color-accent");
    expect(page.editor.state.doc.tokens).toEqual({ "color-accent": "#112233" });
    page.editor.undo();
    await finish(page.sync.flush());
    await vi.advanceTimersByTimeAsync(5000);
    expect(tokensIn(cells)).toEqual({ "color-brand": "#112233" });
    expect(layersIn(cells).get("title").styles.color).toBe("$color-brand");
  });

  it("are reported as they are when only a part of the artboards has the new name", async () => {
    const cells = new MemoryCells();
    let isFull = false;
    const page = await withBrand(cells, withFault((key) => (isFull && key === "canvas/frame/side" ? "quota_exceeded" : undefined)));
    isFull = true;
    const answer = await patchTokens(page, [{ op: "rename", from: "color-brand", to: "color-accent" }]);
    expect(answer).toMatchObject({ ok: false, code: "partly_saved", details: { artboards: { hero: "stored", side: "refused" }, designTokens: "partly_stored" } });
    expect(answer.message).toContain("$color-brand");
    expect(tokensIn(cells)).toEqual({ "color-brand": "#112233", "color-accent": "#112233" });
    isFull = false;
    // The advice in the answer leads to the end.
    expect(await patchTokens(page, [{ op: "delete", name: "color-brand", replaceWith: "color-accent" }])).toMatchObject({ ok: true });
    expect(tokensIn(cells)).toEqual({ "color-accent": "#112233" });
    expect(layersIn(cells, "side").get("side").styles.color).toBe("$color-accent");
  });

  it("do not claim that nothing was applied when the new name is stored and no artboard is", async () => {
    const cells = new MemoryCells();
    let isFull = false;
    const page = await withBrand(cells, withFault((key) => (isFull && key.startsWith("canvas/frame/") ? "quota_exceeded" : undefined)));
    isFull = true;
    const answer = await patchTokens(page, [{ op: "rename", from: "color-brand", to: "color-accent" }]);
    expect(answer).toMatchObject({ ok: false, code: "partly_saved" });
    expect(answer.message).not.toContain("Nothing was applied");
  });

  it("of two agents at once are all there", async () => {
    for (let round = 0; round < 10; round += 1) {
      const cells = new MemoryCells();
      const pages = [await openPage(cells, "one", slow(10, 200)), await openPage(cells, "two", slow(10, 200))];
      const answers = await finish(Promise.all(pages.map((page, i) => page.call("patch_tokens", { ops: [{ op: "upsert", name: "color-" + "ab"[i], value: "#11223" + i }] }))));
      expect(answers.map(({ ok }) => ok)).toEqual([true, true]);
      expect(tokensIn(cells)).toEqual({ "color-a": "#112230", "color-b": "#112231" });
      expect(copiesIn(cells)).toEqual([]);
    }
  });

  it("with the same name and two values make one of two agents hear of a conflict", async () => {
    for (let round = 0; round < 10; round += 1) {
      const cells = new MemoryCells();
      const pages = [await openPage(cells, "one", slow(10, 200)), await openPage(cells, "two", slow(10, 200))];
      const answers = await finish(Promise.all(pages.map((page, i) => page.call("patch_tokens", { ops: [{ op: "upsert", name: "color-a", value: "#11223" + i }] }))));
      expect(answers.map(({ ok, code }) => (ok ? "ok" : code)).sort()).toEqual(["conflict", "ok"]);
      expect(tokensIn(cells)).toEqual({ "color-a": "#11223" + answers.findIndex(({ ok }) => ok) });
    }
  });

  it("are not removed while a person uses them in an edit that is not stored yet", async () => {
    const cells = new MemoryCells();
    let isFull = false;
    const page = await openPage(cells, "one", withFault((key) => (isFull && key === "canvas/frame/hero" ? "quota_exceeded" : undefined)));
    await patchTokens(page, [{ op: "upsert", name: "color-brand", value: "#112233" }]);
    isFull = true;
    page.editor.edit([color("title", "$color-brand") as never], "Person");
    const answer = await patchTokens(page, [{ op: "delete", name: "color-brand" }]);
    expect(answer).toMatchObject({ ok: false, code: "conflict" });
    expect(tokensIn(cells)).toEqual({ "color-brand": "#112233" });
  });

  it("with a hash that is out of date change nothing", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one"), await openPage(cells, "two")];
    const { value } = await finish(one.call("list_tokens"));
    await patchTokens(two, [{ op: "upsert", name: "color-a", value: "#111111" }]);
    const answer = await patchTokens(one, [{ op: "upsert", name: "color-b", value: "#222222" }], { expectedTokenHash: value.contentHash.tokens });
    expect(answer).toMatchObject({ ok: false, code: "conflict" });
    expect(tokensIn(cells)).toEqual({ "color-a": "#111111" });
  });
});

describe("pages that an agent changes", () => {
  it("are stored when the answer comes, and two agents add one each", async () => {
    for (let round = 0; round < 10; round += 1) {
      const cells = new MemoryCells();
      const pages = [await openPage(cells, "one", slow(10, 200)), await openPage(cells, "two", slow(10, 200))];
      const answers = await finish(Promise.all(pages.map((page, i) => page.call("patch_pages", { ops: [{ op: "create", name: "New " + i }] }))));
      expect(answers.map(({ ok }) => ok)).toEqual([true, true]);
      expect(stored(cells, INDEX).pages.map(({ name }: { name: string }) => name).sort()).toEqual(["New 0", "New 1", "Page 1"]);
      for (const { value } of answers) expect(stored(cells, INDEX).pages.map(({ id }: { id: string }) => id)).toContain(value.createdPageIds[0]);
    }
  });

  it("go with their artboards, and the answer names each", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    await patchPages(page, [{ op: "create", name: "Rest" }]);
    const answer = await patchPages(page, [{ op: "delete", pageId: "page-1", force: true }]);
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored", side: "stored" } } });
    const fresh = (await openPage(cells, "fresh")).editor.state.doc;
    expect(fresh.pages.map(({ name }) => name)).toEqual(["Rest"]);
    expect(Object.keys(fresh.frames)).toEqual([]);
  });

  it("do not take an artboard along that someone else has just put there", async () => {
    for (let round = 0; round < 10; round += 1) {
      const cells = new MemoryCells();
      const [one, two] = [await openPage(cells, "one", slow(10, 200)), await openPage(cells, "two", slow(10, 200))];
      await patchPages(one, [{ op: "create", name: "Rest" }]);
      await vi.advanceTimersByTimeAsync(3000);
      const [gone, made] = await finish(Promise.all([one.call("patch_pages", { ops: [{ op: "delete", pageId: "page-1", force: true }] }), two.patch([{ op: "insert", parentId: "page-1", node: { id: "fresh", tag: "div", name: "Fresh" } }])]));
      await vi.advanceTimersByTimeAsync(5000);
      const { doc } = (await openPage(cells, "after")).editor.state;
      const isThere = Object.values(doc.nodes).some(({ name }) => name === "Fresh");
      // Whoever hears that it is stored finds it, unless the other one could see it before deleting.
      if (made!.ok) expect([isThere, gone!.ok], "round " + round).toEqual([true, gone!.ok]);
    }
  });

  it("leave an artboard whose own page is gone where it is when they get another order", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    const { value } = await patchPages(page, [{ op: "create", name: "Rest" }]);
    // Someone has put it on a page that was deleted at the same moment.
    const record = stored(cells, "canvas/frame/side");
    cells.cells.set("canvas/frame/side", { value: JSON.stringify({ ...record, frame: { ...record.frame, pageId: "p-gone" } }), rev: 9 });
    const two = await openPage(cells, "two");
    expect(two.editor.state.doc.frames.side!.pageId).toBe("page-1");
    expect(await patchPages(two, [{ op: "reorder", pageIds: [value.createdPageIds[0], "page-1"] }])).toMatchObject({ ok: true });
    expect((await openPage(cells, "fresh")).editor.state.doc.frames.side!.pageId).toBe("page-1");
  });

  it("with an older list of pages are a conflict and not a mistake of the agent", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openPage(cells, "one", slow(10, 200)), await openPage(cells, "two", slow(10, 200))];
    const { value } = await patchPages(one, [{ op: "create", name: "Rest" }]);
    await vi.advanceTimersByTimeAsync(3000);
    const [, answer] = await finish(Promise.all([one.call("patch_pages", { ops: [{ op: "create", name: "Third" }] }), two.call("patch_pages", { ops: [{ op: "reorder", pageIds: [value.createdPageIds[0], "page-1"] }] })]));
    if (!answer!.ok) expect(answer).toMatchObject({ code: "conflict" });
    expect(stored(cells, INDEX).pages).toHaveLength(3);
  });
});

describe("a large image", () => {
  const src = "data:image/png;base64," + "A".repeat(400_000);
  const insert = (id: string, parentId = "hero") => ({ op: "insert", parentId, node: { id, tag: "img", attrs: { src } } });
  const limit = (storage: CanvasStorage): CanvasStorage => ({ ...storage, maxValueBytes: 256 * 1024, set: async (key, value, options) => {
    if (value.length > 256 * 1024) throw new Error("value_too_large");
    return storage.set(key, value, options);
  } });
  const imageIn = (page: Page) => Object.values(page.editor.state.doc.nodes).find(({ tag }) => tag === "img")?.attrs.src;

  it("is stored as a whole when the answer comes", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", limit);
    expect(await finish(page.patch([insert("photo")]))).toMatchObject({ ok: true });
    expect(imageIn(await openPage(cells, "fresh", limit))).toBe(src);
  });

  it("is never referred to before all of it is there", async () => {
    const cells = new MemoryCells();
    let pieces = 0;
    const page = await openPage(cells, "one", (storage) => withFault((key) => (key.startsWith(ASSET_PREFIX) && (pieces += 1) > 1 ? "quota_exceeded" : undefined))(limit(storage)));
    const before = cells.cells.get("canvas/frame/hero")!.value;
    const answer = await finish(page.patch([insert("photo")]));
    expect(answer).toMatchObject({ ok: false, code: "not_saved" });
    expect(answer.message).toContain("Nothing was applied");
    expect(cells.cells.get("canvas/frame/hero")!.value).toBe(before);
  });

  it("is never referred to while pieces are missing because the writes of a minute are used up", async () => {
    for (const who of ["agent", "person"]) {
      const cells = new MemoryCells();
      // Small pieces, so that the image needs more writes than a minute has.
      const page = await openPage(cells, "one", (storage) => ({ ...storage, maxValueBytes: 21_024, writesPerMinute: 12 }));
      await vi.advanceTimersByTimeAsync(61_000);
      const missing: string[] = [];
      cells.listeners.add(() => {
        for (const [, hash, count] of cells.cells.get("canvas/frame/hero")!.value!.matchAll(/goat-asset:\/\/sha256\/([0-9a-f]{64})\?chunks=(\d+)/g)) {
          for (let i = 0; i < Number(count); i += 1) if (!cells.cells.get(`${ASSET_PREFIX}${hash}/${i}`)?.value) missing.push(`${hash} ${i}`);
        }
      });
      let tries = 0;
      if (who === "person") {
        page.editor.edit([insert("photo") as never], "Person");
        await finish(page.sync.flush());
        expect(page.editor.state.status.state).toBe("unsaved");
        await vi.advanceTimersByTimeAsync(180_000);
        expect(page.editor.state.status.state).toBe("saved");
      } else {
        let answer = await finish(page.patch([insert("photo")]));
        expect(answer).toMatchObject({ ok: false, code: "not_saved", details: { reason: "rate_limited" } });
        // What is stored of the image stays, so that trying again leads to the end.
        for (; !answer.ok && tries < 8; tries += 1) {
          await vi.advanceTimersByTimeAsync(61_000);
          answer = await finish(page.patch([insert("photo")]));
        }
        expect(answer.ok).toBe(true);
      }
      expect(missing, who).toEqual([]);
      expect(imageIn(await openPage(cells, "fresh"))).toBe(src);
    }
  });

  it("is not sent any further once the agent has its answer", async () => {
    const cells = new MemoryCells();
    const sent: string[] = [];
    const page = await openPage(cells, "one", (storage) => ({ ...limit(storage), set: async (key, value, options) => {
      sent.push(key);
      if (key.startsWith(ASSET_PREFIX)) await new Promise((resolve) => setTimeout(resolve, 7000));
      return storage.set(key, value, options);
    } }));
    sent.length = 0;
    const answer = await finish(page.patch([insert("photo")]));
    expect(answer.ok).toBe(false);
    const count = sent.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.slice(count)).toEqual([]);
    expect(sent.filter((key) => key === "canvas/frame/hero")).toEqual([]);
    expect(page.editor.state.status.state).toBe("saved");
  });

  it("stays when two agents and a person work in the same artboard", async () => {
    const cells = new MemoryCells();
    const open = (name: string) => openPage(cells, name, (storage) => slow(10, 200)(limit(storage)));
    const pages = [await open("one"), await open("two"), await open("person")];
    pages[2]!.editor.edit([{ op: "update_text", nodeId: "title", text: "By hand" }], "Person");
    const answers = await finish(Promise.all([pages[0]!.patch([insert("photo")]), pages[1]!.patch([{ op: "insert", parentId: "hero", node: { id: "more", tag: "div", name: "More" } }])]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answers.map(({ ok }) => ok)).toEqual([true, true]);
    const fresh = await open("fresh");
    expect(imageIn(fresh)).toBe(src);
    expect(fresh.editor.state.doc.nodes.title!.text).toBe("By hand");
    expect(Object.values(fresh.editor.state.doc.nodes).some(({ name }) => name === "More")).toBe(true);
    expect(copiesIn(cells)).toEqual([]);
  });

  it("does not hold up the words of a person when the page goes away", async () => {
    const cells = new MemoryCells();
    await finish((await openPage(cells, "one", limit)).patch([insert("photo")]));
    let isGone = false;
    // From the moment the page goes, nothing gets an answer any more.
    const page = await openPage(cells, "person", (storage) => ({ ...limit(storage), getWithRev: (key) => (isGone ? new Promise(() => {}) : storage.getWithRev(key)), set: (key, value, options) => {
      const done = limit(storage).set(key, value, options);
      return isGone ? new Promise(() => {}) : done;
    } }));
    page.editor.edit([{ op: "update_text", nodeId: "title", text: "Last words" }], "Person");
    isGone = true;
    void page.sync.flush(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(layersIn(cells).get("title").text).toBe("Last words");
  });
});

/** Found by the review of this merge. */
describe("tokens and pages", () => {
  const hero = "canvas/frame/hero";
  const upsert = { op: "upsert", name: "color-old", value: "#112233" };
  const rename = { op: "rename", from: "color-old", to: "color-new" };
  const useOld = { op: "update_style", nodeId: "title", styles: { color: "$color-old" } };
  const change = async (page: Page, tool: string, ops: readonly unknown[]) => {
    const answer = await finish(page.call(tool, { ops }));
    expect(answer.ok, answer.message).toBe(true);
    await finish(page.sync.flush());
    return answer.value;
  };

  it("are not taken for deleted because someone else has written the list", async () => {
    const c = new MemoryCells();
    const other = memoryStorage(c, "other");
    let armed = false;
    const p = await openPage(c, "p", (s) => ({ ...s, async set(k, v, o) {
      if (armed && k === INDEX) {
        armed = false;
        await other.set(INDEX, JSON.stringify({ ...stored(c, INDEX), tokens: { "color-x": "#111111" } }));
        throw new Error("storage_timeout");
      }
      return s.set(k, v, o);
    } }));
    const pageId = (await change(p, "patch_pages", [{ op: "create", name: "Blank" }])).createdPageIds[0];
    armed = true;
    const a = await finish(p.call("patch_pages", { ops: [{ op: "delete", pageId }] }));
    await finish(p.sync.flush());
    expect(armed).toBe(false);
    expect(a.ok && stored(c, INDEX).pages.some(({ id }: { id: string }) => id === pageId)).toBe(false);
  });

  it("are removed with a warning when someone begins to use them at the last moment", async () => {
    const c = new MemoryCells();
    let armed = false;
    let person: Page | null = null;
    const p = await openPage(c, "p", (s) => ({ ...s, async set(k, v, o) {
      if (armed && k === INDEX) {
        armed = false;
        person!.editor.edit([useOld as never], "Color");
        await person!.sync.flush();
      }
      return s.set(k, v, o);
    } }));
    await change(p, "patch_tokens", [upsert]);
    person = await openPage(c, "person");
    armed = true;
    const a = await finish(p.call("patch_tokens", { ops: [{ op: "delete", name: "color-old" }] }));
    await finish(p.sync.flush());
    expect(layersIn(c).get("title").styles.color).toBe("$color-old");
    if (!stored(c, INDEX).tokens?.["color-old"] && a.ok) expect(a.value.warning).toBeTruthy();
  });

  it("with two new names at once are a conflict, also with the revision of an artboard", async () => {
    const c = new MemoryCells();
    const p = await openPage(c, "one");
    const q = await openPage(c, "two");
    const rev = p.editor.state.doc.frames.hero!.rev;
    const answers = await finish(Promise.all([p, q].map((w, i) => w.call("patch_pages", {
      ops: [{ op: "rename", pageId: "page-1", name: "New " + i }], expectedRev: { hero: rev }
    }))));
    expect(answers.map((a) => (a.ok ? "ok" : a.code)).sort()).toEqual(["conflict", "ok"]);
  });

  it("are half renamed when only the first write has arrived, and its reply was lost", async () => {
    const c = new MemoryCells();
    let armed = false;
    let failRead = false;
    const p = await openPage(c, "p", (s) => ({ ...s, onChange: () => () => {},
      async set(k, v, o) {
        const r = await s.set(k, v, o);
        if (armed && k === INDEX) {
          armed = false;
          failRead = true;
          throw new Error("storage_timeout");
        }
        return r;
      },
      async getWithRev(k) {
        if (failRead && k === INDEX) {
          failRead = false;
          throw new Error("storage_timeout");
        }
        return s.getWithRev(k);
      }
    }));
    await change(p, "patch_tokens", [upsert]);
    await change(p, "patch_layers", [useOld]);
    armed = true;
    const a = await finish(p.call("patch_tokens", { ops: [rename] }));
    await finish(p.sync.flush());
    expect(stored(c, INDEX).tokens).toEqual({ "color-old": "#112233", "color-new": "#112233" });
    expect(a).toMatchObject({ ok: false, code: "partly_saved", details: { designTokens: "partly_stored" } });
  });

  it("are all there when a rename makes the old name anew", async () => {
    const c = new MemoryCells();
    let armed = false;
    const p = await openPage(c, "p",(s) => ({ ...s, async set(k, v, o) {
      if (armed && k === hero) throw new Error("quota_exceeded");
      return s.set(k, v, o);
    } }));
    await change(p, "patch_tokens", [upsert]);
    await change(p, "patch_layers", [useOld]);
    armed = true;
    const a = await finish(p.call("patch_tokens", { ops: [rename, { ...upsert, value: "#445566" }] }));
    await finish(p.sync.flush());
    expect(stored(c, INDEX).tokens).toEqual({ "color-old": "#445566", "color-new": "#112233" });
    expect(a).toMatchObject({ ok: false, code: "partly_saved", details: { designTokens: "stored", artboards: { hero: "refused" } } });
  });

  it("keep their name as long as an artboard that uses it cannot be read", async () => {
    const c = new MemoryCells();
    const p = await openPage(c, "p");
    await change(p, "patch_tokens", [upsert]);
    const src = "data:image/png;base64," + "A".repeat(40000);
    await change(p, "patch_layers", [useOld, { op: "insert", parentId: "hero", node: { tag: "img", attrs: { src } } }]);
    p.sync.stop();
    let block = true;
    const q = await openPage(c, "q", (s) => ({ ...s, getWithRev: (k) =>
      block && k.startsWith("canvas/asset/") ? Promise.resolve(null) : s.getWithRev(k)
    }));
    expect(q.editor.state.doc.frames.hero).toBeUndefined();
    block = false;
    const a = await finish(q.call("patch_tokens", { ops: [rename] }));
    await finish(q.sync.flush());
    const fresh = await openPage(c, "fresh");
    const name = fresh.editor.state.doc.nodes.title!.styles.color!.slice(1);
    expect(fresh.editor.state.doc.tokens?.[name], JSON.stringify(a)).toBe("#112233");
  });

  it("that only the screen knows are not used in a stored layer", async () => {
    const c = new MemoryCells();
    let armed = false;
    const p = await openPage(c, "p",(s) => ({ ...s, async set(k, v, o) {
      if (armed && k === INDEX) throw new Error("quota_exceeded");
      return s.set(k, v, o);
    } }));
    armed = true;
    expect(p.editor.editTokens({ "color-old": "#112233" }, "Brand")).toBe(true);
    await finish(p.sync.flush());
    expect((await finish(p.call("list_tokens"))).value.map["color-old"]).toBe("#112233");
    const a = await finish(p.call("patch_layers", { ops: [useOld] }));
    await finish(p.sync.flush());
    const saved = layersIn(c).get("title").styles.color;
    expect(saved === "$color-old" && !stored(c, INDEX).tokens?.["color-old"], JSON.stringify(a)).toBe(false);
  });

  it("are never gone without a word when one agent removes what another one begins to use", async () => {
    const heard: string[] = [];
    for (let round = 0; round < 30; round += 1) {
      const cells = new MemoryCells();
      const [one, two] = [await openPage(cells, "one", slow(10, 200)), await openPage(cells, "two", slow(10, 200))];
      await change(one, "patch_tokens", [upsert]);
      await vi.advanceTimersByTimeAsync(3000);
      const late = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const [removed, used] = await finish(Promise.all([late((round % 6) * 40).then(() => one.call("patch_tokens", { ops: [{ op: "delete", name: "color-old" }] })), late((round % 5) * 50).then(() => two.patch([useOld]))]));
      const isUsed = layersIn(cells).get("title").styles.color === "$color-old";
      const isThere = Object.hasOwn(tokensIn(cells), "color-old");
      if (used!.ok) expect(isUsed).toBe(true);
      if (isUsed && !isThere) expect(removed!.value?.warning ?? used!.message, "round " + round).toBeTruthy();
      heard.push(isUsed ? (isThere ? "used" : "warned") : "removed");
    }
    expect(new Set(heard).size).toBeGreaterThan(1);
  });

  /** A window that gets no piece of an image. */
  const withoutImages = (storage: CanvasStorage): CanvasStorage => ({ ...storage, getWithRev: (key) => (key.startsWith(ASSET_PREFIX) ? Promise.resolve(null) : storage.getWithRev(key)) });
  const photo = { op: "insert", parentId: "hero", node: { tag: "img", attrs: { src: "data:image/png;base64," + "A".repeat(40_000) } } };

  it("keep their name also when only the newest version of an artboard cannot be read", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    await change(page, "patch_tokens", [upsert]);
    const blind = await openPage(cells, "blind", withoutImages);
    await change(page, "patch_layers", [useOld, photo]);
    const answer = await finish(blind.call("patch_tokens", { ops: [rename] }));
    expect(answer).toMatchObject({ ok: false, code: "not_saved", details: { reason: "unreadable", frameId: "hero" } });
    expect(tokensIn(cells)).toEqual({ "color-old": "#112233" });
  });

  it("are not held back by an unreadable artboard that uses one with a longer name", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    await change(page, "patch_tokens", [upsert, { ...upsert, name: "color-old-dark" }]);
    await change(page, "patch_layers", [color("title", "$color-old-dark"), photo]);
    const blind = await openPage(cells, "blind", withoutImages);
    expect(await finish(blind.call("patch_tokens", { ops: [rename] }))).toMatchObject({ ok: true });
    expect(tokensIn(cells)).toEqual({ "color-new": "#112233", "color-old-dark": "#112233" });
  });

  it("that are removed right before a layer with them is stored are named in the answer", async () => {
    const cells = new MemoryCells();
    let other: Page | null = null;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
      const window = key === hero ? other : null;
      if (window) other = null;
      if (window) expect(await window.call("patch_tokens", { ops: [{ op: "delete", name: "color-old" }] })).toMatchObject({ ok: true });
      return storage.set(key, value, options);
    } }));
    await change(page, "patch_tokens", [upsert]);
    other = await openPage(cells, "two");
    const answer = await finish(page.patch([useOld]));
    expect(answer).toMatchObject({ ok: true, value: { artboards: { hero: "stored" } } });
    expect(answer.value.warning).toContain("$color-old");
  });

  it.each(["first list", "artboard", "last list", "refused artboard", "refused last list", "nothing"])("get one undo step that leads back to the start: %s", async (fault) => {
    const cells = new MemoryCells();
    let isArmed = false;
    let lists = 0;
    let silent = "";
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      if (isArmed && key === INDEX) lists += 1;
      if (isArmed && ((fault === "refused artboard" && key === hero) || (fault === "refused last list" && key === INDEX && lists === 2))) throw new Error("quota_exceeded");
      const result = await storage.set(key, value, options);
      // It is stored, but the reply is lost, and the storage does not tell of it at once either.
      if (!isArmed || !((fault === "first list" && key === INDEX && lists === 1) || (fault === "last list" && key === INDEX && lists === 2) || (fault === "artboard" && key === hero))) return result;
      silent = key;
      throw new Error("storage_timeout");
    }, getWithRev: async (key) => {
      if (key !== silent) return storage.getWithRev(key);
      silent = "";
      throw new Error("storage_timeout");
    } }));
    await change(page, "patch_tokens", [upsert]);
    await change(page, "patch_layers", [useOld]);
    const steps = page.editor.state.history.past.length;
    isArmed = true;
    await finish(page.call("patch_tokens", { ops: [rename] }));
    await finish(page.sync.flush());
    isArmed = false;
    expect(page.editor.state.history.past.length - steps).toBe(1);
    page.editor.undo();
    await finish(page.sync.flush());
    expect(tokensIn(cells)).toEqual({ "color-old": "#112233" });
    expect(layersIn(cells).get("title").styles.color).toBe("$color-old");
  });

  it("that a person has just made can be changed with the hash of the list that shows them", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    page.editor.editTokens({ "color-old": "#112233" }, "Color");
    const { value } = await finish(page.call("list_tokens"));
    expect(await patchTokens(page, [{ ...upsert, value: "#445566" }], { expectedTokenHash: value.contentHash.tokens })).toMatchObject({ ok: true });
    expect(tokensIn(cells)).toEqual({ "color-old": "#445566" });
  });

  it("stay as the person has left them when the reply to a save was lost and someone has changed the name since", async () => {
    const cells = new MemoryCells();
    let isArmed = false;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (!isArmed || key !== INDEX) return result;
      isArmed = false;
      throw new Error("storage_timeout");
    } }));
    page.editor.renameDoc("First");
    page.editor.addPage();
    isArmed = true;
    await finish(page.sync.flush());
    const other = await openPage(cells, "two");
    other.editor.renameDoc("Later");
    await finish(other.sync.flush());
    page.editor.undo();
    await finish(page.sync.flush());
    expect(stored(cells, INDEX)).toMatchObject({ name: "Later", pages: [{ id: "page-1" }] });
  });

  it("are not held back by an unreadable artboard that only has the name in a text", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one");
    await change(page, "patch_tokens", [upsert]);
    await change(page, "patch_layers", [{ op: "update_text", nodeId: "title", text: "Use $color-old for this sample" }, photo]);
    const blind = await openPage(cells, "blind", withoutImages);
    expect(await finish(blind.call("patch_tokens", { ops: [rename] }))).toMatchObject({ ok: true });
    expect(tokensIn(cells)).toEqual({ "color-new": "#112233" });
  });

  it.each(["through another token before", "and the reply is lost", "and the last look fails", "and the last look takes too long"])("that are removed right before a layer with them is stored are never kept quiet: %s", async (kind) => {
    const cells = new MemoryCells();
    let other: Page | null = null;
    let silent = "";
    let removed: { ok: boolean; value?: { warning?: string } } | null = null;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const window = key === hero ? other : null;
      if (!window) return storage.set(key, value, options);
      other = null;
      removed = await window.call("patch_tokens", { ops: [kind.startsWith("through") ? rename : { op: "delete", name: "color-old" }] });
      const result = await storage.set(key, value, options);
      if (kind.includes("last look")) silent = INDEX;
      if (!kind.includes("reply")) return result;
      silent = hero;
      throw new Error("storage_timeout");
    }, getWithRev: async (key) => {
      if (key !== silent) return storage.getWithRev(key);
      silent = "";
      if (!kind.includes("too long")) throw new Error("storage_timeout");
      await new Promise((resolve) => setTimeout(resolve, 11_000));
      return storage.getWithRev(key);
    } }));
    await change(page, "patch_tokens", [upsert]);
    if (kind.startsWith("through")) {
      await change(page, "patch_tokens", [{ op: "upsert", name: "color-alias", value: "$color-old" }]);
      await change(page, "patch_layers", [color("title", "$color-alias")]);
    }
    other = await openPage(cells, "two");
    const answer = await finish(page.patch([useOld]));
    expect(removed).toMatchObject({ ok: true });
    expect(layersIn(cells).get("title").styles.color).toBe("$color-old");
    expect(answer.value?.warning ?? removed!.value?.warning).toBeTruthy();
  });

  it("are looked up in the newest list although no notice of it has come", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {} }));
    await change(page, "patch_tokens", [upsert, { op: "upsert", name: "color-alias", value: "$color-old" }]);
    await change(page, "patch_layers", [color("title", "$color-alias")]);
    await change(await openPage(cells, "two"), "patch_tokens", [rename]);
    expect(await finish(page.patch([useOld]))).toMatchObject({ ok: false, code: "conflict" });
    expect(layersIn(cells).get("title").styles.color).toBe("$color-alias");
  });

  it("can be undone as soon as the answer is there, also while the last look at the storage takes long", async () => {
    const cells = new MemoryCells();
    let isArmed = false;
    let silent = "";
    let isSlow = false;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (!isArmed || key !== hero) return result;
      isArmed = false;
      silent = hero;
      throw new Error("storage_timeout");
    }, getWithRev: async (key) => {
      if (key === silent) {
        silent = "";
        isSlow = true;
        throw new Error("storage_timeout");
      }
      if (isSlow && key === INDEX) {
        isSlow = false;
        await new Promise((resolve) => setTimeout(resolve, 14_000));
      }
      return storage.getWithRev(key);
    } }));
    await change(page, "patch_tokens", [upsert]);
    page.editor.edit([{ op: "update_text", nodeId: "b", text: "Words of a person" }], "Person");
    await finish(page.sync.flush());
    isArmed = true;
    expect(await finish(page.patch([useOld]))).toMatchObject({ ok: true });
    page.editor.undo();
    await vi.advanceTimersByTimeAsync(20_000);
    await finish(page.sync.flush());
    expect(layersIn(cells).get("b").text).toBe("Words of a person");
    expect(layersIn(cells).get("title").styles.color).toBeUndefined();
    page.editor.redo();
    await finish(page.sync.flush());
    expect(layersIn(cells).get("title").styles.color).toBe("$color-old");
  });

  it("do not hold up the next call once the agent has its answer", async () => {
    const cells = new MemoryCells();
    let isArmed = false;
    let silent = "";
    let hasAnswer = false;
    const late: string[] = [];
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (!isArmed || key !== hero) return result;
      isArmed = false;
      silent = hero;
      throw new Error("storage_timeout");
    }, getWithRev: async (key) => {
      if (key === silent) {
        silent = "";
        await new Promise((resolve) => setTimeout(resolve, 11_000));
        throw new Error("storage_timeout");
      }
      if (hasAnswer && key === INDEX) {
        late.push(key);
        await new Promise((resolve) => setTimeout(resolve, 14_000));
      }
      return storage.getWithRev(key);
    } }));
    await change(page, "patch_tokens", [upsert]);
    isArmed = true;
    expect(await finish(page.patch([useOld]))).toMatchObject({ ok: false, code: "unconfirmed" });
    hasAnswer = true;
    await vi.advanceTimersByTimeAsync(1500);
    expect(await finish(page.patch([{ op: "update_text", nodeId: "b", text: "Next" }]))).toMatchObject({ ok: true });
    expect(late).toEqual([]);
  });

  it("do not hold up the next call either when the last look has begun before the answer", async () => {
    const cells = new MemoryCells();
    let isSlow = false;
    let began = 0;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (began === 0 && key === hero && value.includes("$color-old")) isSlow = true;
      return result;
    }, getWithRev: async (key) => {
      if (isSlow && key === INDEX) {
        isSlow = false;
        began = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 11_500));
      }
      return storage.getWithRev(key);
    } }));
    await change(page, "patch_tokens", [upsert]);
    const answer = await finish(page.patch([useOld]));
    expect(answer).toMatchObject({ ok: true });
    expect(answer.value?.warning).toContain("did not answer");
    const since = Date.now();
    expect(since - began).toBeLessThan(11_000);
    expect(await finish(page.patch([{ op: "update_text", nodeId: "b", text: "Next" }]))).toMatchObject({ ok: true });
    expect(Date.now() - since).toBeLessThan(500);
  });

  it("are named in a warning that also says what could not be looked up", async () => {
    const cells = new MemoryCells();
    let other: Page | null = null;
    let isSilent = false;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const window = key === INDEX ? other : null;
      if (window) {
        other = null;
        await window.patch([useOld, { ...useOld, nodeId: "side" }]);
        isSilent = true;
      }
      return storage.set(key, value, options);
    }, getWithRev: async (key) => {
      if (isSilent && key === "canvas/frame/side") throw new Error("storage_timeout");
      return storage.getWithRev(key);
    } }));
    await change(page, "patch_tokens", [upsert]);
    other = await openPage(cells, "two");
    const answer = await patchTokens(page, [{ op: "delete", name: "color-old" }]);
    expect(answer).toMatchObject({ ok: true });
    expect(answer.value?.warning).toContain("Hero");
    expect(answer.value?.warning).toContain("did not answer");
  });

  it.each(["is gone", "cannot be read"])("bring a warning when the list %s at the last look", async (kind) => {
    const cells = new MemoryCells();
    let isArmed = false;
    const page = await openPage(cells, "one", (storage) => ({ ...storage, onChange: () => () => {}, set: async (key, value, options) => {
      const result = await storage.set(key, value, options);
      if (!isArmed || key !== hero) return result;
      isArmed = false;
      if (kind === "is gone") await memoryStorage(cells, "elsewhere").delete(INDEX);
      else await memoryStorage(cells, "elsewhere").set(INDEX, "{");
      return result;
    } }));
    await change(page, "patch_tokens", [upsert]);
    isArmed = true;
    expect((await finish(page.patch([useOld]))).value?.warning).toContain("did not answer");
  });

  // A layer that names an alias follows it. So it makes no difference whether the two came at the same moment or one after the other.
  it.each([["use", "delete"], ["use", "rename"], ["remove", "delete"], ["remove", "rename"]])("end as they would one after the other when what an alias leads to is removed: %s first, by a %s", async (first, how) => {
    const ops = [how === "rename" ? { op: "rename", from: "color-old", to: "color-new" } : { op: "delete", name: "color-old", replaceWith: "color-blue" }];
    const use = (page: Page) => page.patch([color("title", "$color-alias")]);
    const remove = (page: Page) => page.call("patch_tokens", { ops });
    const ends: unknown[] = [];
    for (const isSameMoment of [false, true]) {
      const cells = new MemoryCells();
      let begin: (() => Promise<unknown>) | null = null;
      const page = await openPage(cells, "one", (storage) => ({ ...storage, set: async (key, value, options) => {
        const other = key === (first === "use" ? INDEX : hero) ? begin : null;
        if (other) {
          begin = null;
          expect(await other()).toMatchObject({ ok: true });
        }
        return storage.set(key, value, options);
      } }));
      await change(page, "patch_tokens", [upsert, { op: "upsert", name: "color-blue", value: "#0000ff" }, { op: "upsert", name: "color-alias", value: "$color-old" }]);
      const two = await openPage(cells, "two");
      begin = () => (first === "use" ? use : remove)(two);
      if (!isSameMoment) {
        const early = begin;
        begin = null;
        expect(await finish(early())).toMatchObject({ ok: true });
        await vi.advanceTimersByTimeAsync(3000);
      }
      expect(await finish((first === "use" ? remove : use)(page))).toMatchObject({ ok: true });
      expect(begin).toBeNull();
      await vi.advanceTimersByTimeAsync(3000);
      ends.push({ tokens: tokensIn(cells), color: layersIn(cells).get("title").styles.color });
    }
    expect(ends[1]).toEqual(ends[0]);
    expect(ends[0]).toEqual({ color: "$color-alias", tokens: { "color-blue": "#0000ff", ...(how === "rename" ? { "color-new": "#112233", "color-alias": "$color-new" } : { "color-alias": "$color-blue" }) } });
  });
});
