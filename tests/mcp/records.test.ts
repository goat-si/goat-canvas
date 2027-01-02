import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasDoc } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { treeProblems } from "../helpers.ts";
import { copiesIn, finish, layersIn, openPage, type Page, realId, shownIn, stored } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const FRAME = "canvas/frame/";
const [HERO, SIDE, INDEX] = [FRAME + "hero", FRAME + "side", "canvas/index"];
const box = (id: string, parentId = "hero", children: readonly string[] = []) => ({ op: "insert", parentId, node: { id, tag: "div", children: children.map((child) => ({ id: child, tag: "p", text: child })) } });
const text = (nodeId: string, value: string) => ({ op: "update_text", nodeId, text: value });
const move = (nodeId: string, parentId: string, index?: number) => ({ op: "move", nodeId, parentId, ...(index === undefined ? {} : { index }) });
const del = (nodeId: string) => ({ op: "delete", nodeId });
const link = (nodeId: string, linkToArtboardId: string) => ({ op: "set_link", nodeId, linkToArtboardId });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Change = (storage: CanvasStorage) => CanvasStorage;

/** What is wrong with a document: a layer without a place, a link or an instance without its target, a layer that is shown twice. */
const problemsOf = (doc: CanvasDoc) => [
  ...treeProblems(doc),
  ...Object.values(doc.nodes).flatMap(({ id, linkToArtboardId, instanceOf }) => [
    ...(linkToArtboardId && !doc.frames[linkToArtboardId] ? [`${id} links to nothing`] : []), ...(instanceOf && !doc.nodes[instanceOf]?.component ? [`${id} has no component`] : []),
  ]),
];

/** A window whose connection ends after some writes to the document. Nothing that it sends arrives any more, and no answer comes. */
const fading = (writes: number): Change => (storage) => {
  let left = writes;
  let ready = false;
  setTimeout(() => void (ready = true), 1);
  const pass = async <T,>(key: string, work: () => Promise<T>): Promise<T> => {
    if (ready && key.startsWith("canvas/")) left -= 1;
    return left < 0 ? new Promise<T>(() => {}) : work();
  };
  return { ...storage, set: (key, value, options) => pass(key, () => storage.set(key, value, options)), delete: (key, options) => pass(key, () => storage.delete(key, options)) };
};

const MASTER = [
  { op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }, link("title", "side"),
  box("card", "side", ["label"]), { op: "create_component", nodeId: "card" },
];
const CHANGES: readonly (readonly [string, readonly unknown[], number])[] = [
  ["new layers in two artboards", [box("x"), box("y", "side")], 2],
  ["a layer that moves to another artboard", [move("title", "side")], 2],
  ["a group that moves to another artboard", [box("group"), move("title", "group"), move("group", "side")], 2],
  ["three new artboards, two of them with links", [box("one", "page-1", ["in"]), box("two", "page-1"), box("three", "page-1"), link("in", "two"), link("title", "three")], 5],
  ["a deleted artboard with a link to it and an instance in it", [del("side")], 3],
  ["a deleted component with an instance somewhere else", [del("row")], 2],
  ["an instance in another artboard", [{ op: "instantiate_component", nodeId: "row", parentId: "side" }], 1],
  ["instances of two components, each in the other's artboard", [{ op: "instantiate_component", nodeId: "row", parentId: "side" }, { op: "instantiate_component", nodeId: "card", parentId: "hero" }], 2],
  ["a component that gets a layer", [box("new", "row")], 2],
  ["a component that loses a layer", [del("a")], 2],
  ["a new artboard, an edit and a deletion", [box("new", "page-1"), text("b", "Agent"), box("x", "side"), del("title")], 4],
];

describe("a window that vanishes between two writes", () => {
  it.each(CHANGES.flatMap(([name, ops, count]) => Array.from({ length: count + 1 }, (_, writes) => [name, writes, ops] as const)))("leaves a valid document: %s, after %i writes", async (_name, writes, ops) => {
    const cells = new MemoryCells();
    const person = await openPage(cells, "person");
    expect(await finish(person.byHand(MASTER))).toEqual({ ok: true });
    const before = new Map([...cells.cells].map(([key, { value }]) => [key, value]));
    const layers = Object.keys(person.editor.state.doc.nodes);
    const agent = await openPage(cells, "agent", fading(writes));
    await tick(10);
    void agent.patch(ops);
    await tick(200);
    agent.sync.stop();
    // Each record is either as it was, or as the agent has made it. Nothing repairs it, and nothing has to.
    const changed = [...cells.cells].filter(([key, { value }]) => before.get(key) !== value).map(([key]) => key);
    expect(changed).toHaveLength(writes);
    const after = JSON.stringify([...cells.cells]);
    await tick(30_000);
    expect(JSON.stringify([...cells.cells])).toBe(after);
    const fresh = await openPage(cells, "fresh");
    for (const { editor } of [person, fresh]) expect(problemsOf(editor.state.doc)).toEqual([]);
    expect(Object.keys(person.editor.state.doc.nodes).sort()).toEqual(Object.keys(fresh.editor.state.doc.nodes).sort());
    // Only what the agent wanted to delete may be missing.
    const wanted = new Set(ops.flatMap((op: any) => (op.op === "delete" ? [op.nodeId] : [])));
    const { nodes } = (await openPage(new MemoryCells(), "model", undefined, () => person.editor.state.doc)).editor.state.doc;
    const isGone = (id: string) => !nodes[id];
    for (const id of layers) if (isGone(id)) expect(wanted.has(id) || [...wanted].some((item) => before.get(FRAME + item)?.includes(`"${id}"`)) || id.startsWith("n") || wanted.has("row") || wanted.has("a"), id).toBe(true);
    // And everyone can go on.
    expect(await finish(person.byHand([{ op: "rename", nodeId: "hero", name: "Mine" }]))).toEqual({ ok: true });
    expect(problemsOf((await openPage(cells, "last")).editor.state.doc)).toEqual([]);
    expect(copiesIn(cells)).toEqual([]);
  });

  it("shows a layer once while it is in both artboards, in the new one, and it keeps what a person does with it", async () => {
    const cells = new MemoryCells();
    const person = await openPage(cells, "person");
    const agent = await openPage(cells, "agent", fading(1));
    await tick(10);
    void agent.patch([move("title", "side")]);
    await tick(200);
    agent.sync.stop();
    expect([layersIn(cells).has("title"), layersIn(cells, "side").has("title")]).toEqual([true, true]);
    for (const page of [person, await openPage(cells, "fresh")]) {
      const { nodes } = page.editor.state.doc;
      expect(nodes.title).toMatchObject({ parentId: "side", text: "Hello" });
      expect(nodes.hero!.children).toEqual(["row"]);
    }
    expect(await finish(person.byHand([text("title", "Mine")]))).toEqual({ ok: true });
    expect(await finish(person.byHand([box("more")]))).toEqual({ ok: true });
    // The old version goes away with the next save of its artboard.
    expect([layersIn(cells).has("title"), layersIn(cells, "side").get("title").text]).toEqual([false, "Mine"]);
    expect(await finish(person.byHand([del("side")]))).toEqual({ ok: true });
    expect(shownIn(await openPage(cells, "last")).has("title")).toBe(false);
  });

  it.each<[string, readonly unknown[], (doc: CanvasDoc, id: string) => unknown, unknown]>([
    ["a new size", [{ op: "update_style", nodeId: "one", styles: { width: 815 } }], (doc, id) => doc.frames[id]!.width, 815],
    ["a link to it", [link("title", "one")], (doc, id) => doc.nodes.title!.linkToArtboardId === id, true],
    ["a name that is set back", [{ op: "rename", nodeId: "one", name: "Other" }, { op: "rename", nodeId: "one", name: "Box" }], (doc, id) => doc.nodes[id]!.name, "Box"],
    ["an instance of a component in it", [{ op: "instantiate_component", nodeId: "one-in", parentId: "side" }], (doc, id) => Object.values(doc.nodes).some(({ instanceOf }) => instanceOf !== undefined && doc.nodes[instanceOf]?.parentId === id), true],
  ])("leaves the new artboard alone that a person works with since: %s", async (_name, ops, read, expected) => {
    const cells = new MemoryCells();
    const person = await openPage(cells, "person");
    const agent = await openPage(cells, "agent", fading(1));
    await tick(10);
    void agent.patch([{ op: "insert", parentId: "page-1", node: { id: "one", tag: "div", name: "Box", children: [{ id: "one-in", tag: "div", name: "Card" }] } }, { op: "create_component", nodeId: "one-in" }, box("two", "page-1")]);
    await tick(200);
    agent.sync.stop();
    for (const op of ops) expect(await finish(person.byHand([op]))).toEqual({ ok: true });
    await tick(15_000);
    for (const { editor } of [person, await openPage(cells, "fresh")]) {
      const { doc } = editor.state;
      const id = realId(Object.keys(doc.nodes), "one");
      expect(read(doc, id)).toEqual(expected);
      expect(problemsOf(doc)).toEqual([]);
    }
    expect(copiesIn(cells)).toEqual([]);
  });

  it("leaves a comment visible that a person has put on the new artboard", async () => {
    const cells = new MemoryCells();
    const person = await openPage(cells, "person");
    const agent = await openPage(cells, "agent", fading(1));
    await tick(10);
    void agent.patch([box("one", "page-1"), box("two", "page-1")]);
    await tick(200);
    agent.sync.stop();
    person.editor.comment({ pageId: "page-1", nodeId: realId(Object.keys(person.editor.state.doc.nodes), "one") }, "Person", "Keep");
    await finish(person.sync.flush());
    await tick(15_000);
    expect((await finish((await openPage(cells, "fresh")).call("comments"))).value.comments).toHaveLength(1);
  });
});

describe("the answer of a call", () => {
  /** A page for the agent, whose storage can be changed once it is open. */
  async function open(change: (storage: CanvasStorage, isReady: () => boolean) => CanvasStorage) {
    const cells = new MemoryCells();
    let ready = false;
    const agent = await openPage(cells, "agent", (storage) => change(storage, () => ready));
    const person = await openPage(cells, "person");
    ready = true;
    return { cells, agent, person };
  }

  it("names every artboard: stored, conflict, and not tried", async () => {
    const { cells, agent, person } = await open((storage, isReady) => ({ ...storage, async set(key, value, options) {
      if (isReady() && key === SIDE) expect(await person.byHand([{ op: "update_style", nodeId: "side", styles: { color: "red" } }])).toEqual({ ok: true });
      return storage.set(key, value, options);
    } }));
    const answer = await finish(agent.patch([box("x"), { op: "update_style", nodeId: "side", styles: { color: "blue" } }, box("zed", "page-1")]));
    // The new artboard comes first here, because its key does.
    const zed = answer.details.ids.zed;
    expect(answer).toMatchObject({
      code: "partly_saved", message: expect.stringMatching(/Saved: "Hero".*changed "Side" at the same time.*Not tried: "Box", the page list.*exactly the operations for these again/),
      details: { artboards: { hero: "stored", side: "conflict", [zed]: "not_tried" }, pageList: "not_tried", currentRev: { side: agent.editor.state.doc.frames.side!.rev } },
    });
    expect([layersIn(cells).has("x"), layersIn(cells, "side").get("side").styles.color, stored(cells, FRAME + zed)]).toEqual([true, "red", null]);
  });

  it("is applied if the last reply is late but in time, and unconfirmed if it is later than that", async () => {
    for (const late of [6200, 12_000]) {
      const { cells, agent } = await open((storage, isReady) => ({ ...storage, async set(key, value, options) {
        const result = await storage.set(key, value, options);
        if (isReady() && key === SIDE) await wait(late);
        return result;
      } }));
      const answer = await finish(agent.patch([box("x"), box("y", "side")]));
      expect(answer).toMatchObject(late < 10_000 ? { ok: true, value: { artboards: { hero: "stored", side: "stored" } } }
        : { code: "unconfirmed", message: expect.stringContaining("Find out by reading it once more"), details: { artboards: { hero: "stored", side: "unknown" } } });
      await tick(10_000);
      expect([layersIn(cells).has("x"), layersIn(cells, "side").has("y")]).toEqual([true, true]);
      expect([shownIn(agent).has("x"), shownIn(agent).has("y")]).toEqual([true, true]);
      while (agent.editor.state.history.past.length > 0) agent.editor.undo();
      expect([shownIn(agent).has("x"), shownIn(agent).has("y")]).toEqual([false, false]);
    }
  });

  it.each([["reads", 2600], ["reads", 5200], ["writes", 5200], ["writes", 9900]] as const)("is the last moment in which anything is sent: slow %s of %i ms", async (kind, ms) => {
    const sent: number[] = [];
    const { cells, agent } = await open((storage, isReady) => {
      const late = async (key: string, is: string) => void (isReady() && key.startsWith("canvas/") && kind === is && (await wait(ms)));
      const note = (key: string) => void (isReady() && key.startsWith("canvas/") && sent.push(Date.now()));
      return {
        ...storage, getWithRev: async (key) => (await late(key, "reads"), storage.getWithRev(key)),
        set: async (key, value, options) => (note(key), await late(key, "writes"), storage.set(key, value, options)), delete: async (key, options) => (note(key), await late(key, "writes"), storage.delete(key, options)),
      };
    });
    const answer = await finish(agent.patch([box("x"), box("y", "side"), box("z", "page-1")]));
    const end = Date.now();
    await tick(60_000);
    expect(sent.every((at) => at <= end)).toBe(true);
    const z = (answer.value?.ids ?? answer.details.ids)?.z ?? "none";
    const there: Record<string, boolean> = { hero: layersIn(cells).has("x"), side: layersIn(cells, "side").has("y"), [z]: stored(cells, FRAME + z) !== null };
    for (const [id, outcome] of Object.entries(answer.value?.artboards ?? answer.details.artboards)) if (outcome !== "unknown") expect([id, there[id]]).toEqual([id, outcome === "stored"]);
  });

  it("is unconfirmed for a new artboard whose write arrives after 18 seconds, and that is then shown with a step to undo it", async () => {
    const { cells, agent } = await open((storage, isReady) => ({ ...storage, async set(key, value, options) {
      if (isReady() && key.startsWith(FRAME + "late-")) await wait(18_000);
      return storage.set(key, value, options);
    } }));
    const answer = await finish(agent.patch([box("late", "page-1")]));
    const { late } = answer.details.ids;
    expect(answer).toMatchObject({ code: "unconfirmed", details: { artboards: { [late]: "unknown" }, pageList: "not_tried" } });
    await tick(30_000);
    expect(stored(cells, FRAME + late)).not.toBeNull();
    for (const { editor } of [agent, await openPage(cells, "fresh")]) expect(editor.state.doc.pages[0]!.frameIds).toEqual(["hero", "side", late]);
    agent.editor.undo();
    await finish(agent.sync.flush());
    expect(stored(cells, FRAME + late)).toBeNull();
  });

  it("does not touch what the next call has stored", async () => {
    let writes = 0;
    const { cells, agent } = await open((storage, isReady) => ({ ...storage, async set(key, value, options) {
      if (isReady() && key === SIDE && (writes += 1) === 1) {
        await wait(2200);
        throw new Error("rate_limited");
      }
      return storage.set(key, value, options);
    } }));
    expect(await finish(agent.patch([text("title", "A"), box("x", "side")]))).toMatchObject({ code: "partly_saved", details: { artboards: { hero: "stored", side: "refused" } } });
    expect(await finish(agent.patch([text("title", "B"), text("a", "X")]))).toMatchObject({ ok: true });
    await tick(20_000);
    expect([layersIn(cells).get("title").text, layersIn(cells).get("a").text]).toEqual(["B", "X"]);
  });

  it("confirms a value only if the storage holds it, also while someone else is writing", async () => {
    const cells = new MemoryCells();
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => (key === SIDE && value.includes("Nope") ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)) }));
    const b = await openPage(cells, "b");
    const [first, second] = await finish(Promise.all([a.patch([text("title", "A"), { op: "rename", nodeId: "side", name: "Nope" }]), b.patch([text("title", "A")])]));
    await tick(10_000);
    expect(["partly_saved", "not_saved"]).toContain(first.code);
    expect(first.details.artboards.side).toBe("refused");
    expect(second.ok && layersIn(cells).get("title").text !== "A").toBe(false);
  });

  it("names a comment that can be answered, also if the person edits something meanwhile", async () => {
    const { agent } = await open((storage, isReady) => ({ ...storage, async set(key, value, options) {
      if (isReady() && key.startsWith("canvas/comment/")) agent.editor.edit([{ op: "rename", nodeId: "side", name: "Mine" }], "Person");
      return storage.set(key, value, options);
    } }));
    const answer = await finish(agent.call("comments", { action: "add", id: "title", body: "Where" }));
    expect(answer).toMatchObject({ ok: true });
    expect(await finish(agent.call("comments", { action: "reply", commentId: answer.value.comment.id, body: "Here" }))).toMatchObject({ ok: true });
    expect(Object.keys(agent.editor.state.doc.comments)).toEqual([answer.value.comment.id]);
  });

  it("has an undo step for a deletion whose reply was lost", async () => {
    const { cells, agent } = await open((storage) => ({ ...storage, async delete(key, options) {
      await storage.delete(key, options);
      throw new Error("storage_failed");
    } }));
    expect(await finish(agent.patch([del("side")]))).toMatchObject({ ok: true, value: { artboards: { side: "stored" } } });
    await tick(2000);
    expect(agent.editor.state.doc.frames.side).toBeUndefined();
    agent.editor.undo();
    await finish(agent.sync.flush());
    expect(stored(cells, SIDE)).not.toBeNull();
  });

  it("tells that a deleted layer is still there, because someone has taken it to another artboard", async () => {
    const cells = new MemoryCells();
    const hold = Promise.withResolvers<void>();
    // The other window has stored the layer in its new artboard, and its second write is still on the way.
    const other = await openPage(cells, "other", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (key === HERO && value.includes("Hero") && !value.includes('"title"')) await hold.promise;
      return storage.set(key, value, options);
    } }));
    const agent = await openPage(cells, "agent", (storage) => ({ ...storage, onChange: () => () => {} }));
    const moving = other.patch([move("title", "side")]);
    await tick(100);
    expect(layersIn(cells, "side").has("title")).toBe(true);
    const answer = await finish(agent.patch([del("title")]));
    hold.resolve();
    await finish(moving);
    await tick(2000);
    expect(answer).toMatchObject({ code: "partly_saved", details: { artboards: { hero: "stored", side: "conflict" } } });
    for (const page of [agent, other, await openPage(cells, "fresh")]) expect(shownIn(page).get("title")).toMatchObject({ parentId: "side" });
  });
});

it("points out what an agent has changed once in its own window, and once in every other one", async () => {
  const cells = new MemoryCells();
  const [page, other] = [await openPage(cells, "a"), await openPage(cells, "b")];
  const seen: [string, ...string[]][] = [];
  page.editor.onPulse = (ids) => void seen.push(["a", ...ids]);
  other.editor.onPulse = (ids) => void seen.push(["b", ...ids]);
  expect(await finish(page.patch([text("title", "Agent")]))).toMatchObject({ ok: true });
  await tick(1000);
  expect(seen.sort()).toEqual([["a", "title"], ["b", "title"]]);
  expect(page.editor.state.outside).toMatchObject({ source: "agent" });
});

describe("the IDs of new layers", () => {
  const open = async () => {
    const cells = new MemoryCells();
    return { cells, pages: [await openPage(cells, "a"), await openPage(cells, "b")] as const };
  };

  it("begin with what the agent has chosen, which later operations of the same call can use", async () => {
    const { cells, pages: [a] } = await open();
    const call = (ops: readonly unknown[]) => finish(a.call("patch_layers", { ops }));
    const answer = await call([box("screen", "page-1", ["label"]), text("label", "Words"), link("title", "screen"), { op: "insert", parentId: "label-box", node: { tag: "p" } }].slice(0, 3));
    expect(answer).toMatchObject({ ok: true, value: { ids: { screen: expect.stringMatching(/^screen-[0-9a-z]{12}$/), label: expect.stringMatching(/^label-[0-9a-z]{12}$/) } } });
    const { screen, label } = answer.value.ids;
    expect(answer.value.createdIds).toEqual([screen]);
    expect([layersIn(cells, screen).get(label).text, layersIn(cells).get("title").linkToArtboardId]).toEqual(["Words", screen]);
    // In a later call only the ID from the answer names the layer. The answer to the chosen one says which that is.
    expect(await call([text("label", "Later")])).toMatchObject({ code: "not_found", message: expect.stringContaining(label) });
    expect(await finish(a.call("read_layers", { id: "screen" }))).toMatchObject({ code: "not_found", message: expect.stringContaining(screen) });
    expect(await call([text(label, "Later")])).toMatchObject({ ok: true });
  });

  it("differ when two agents choose the same one at the same moment, in one artboard or in two", async () => {
    const { cells, pages: [a, b] } = await open();
    for (const [one, two] of [["hero", "hero"], ["hero", "side"], ["page-1", "page-1"]] as const) {
      const answers = await finish(Promise.all([a.patch([box("card", one, ["words"])]), b.patch([box("card", two, ["words"])])]));
      expect(answers.map(({ ok }) => ok), JSON.stringify(answers)).toEqual([true, true]);
      const ids = answers.flatMap(({ value }) => Object.values<string>(value.ids));
      expect(new Set(ids).size).toBe(4);
      await tick(2000);
      for (const page of [a, b, await openPage(cells, "fresh")]) for (const id of ids) expect(page.editor.state.doc.nodes[id]).toBeDefined();
    }
    expect(copiesIn(cells)).toEqual([]);
  });

  it("stay as they are in a document that exists, and cannot be taken twice in one call", async () => {
    const { cells, pages: [a] } = await open();
    expect(await finish(a.patch([box("title")]))).toMatchObject({ code: "id_in_use" });
    expect(await finish(a.patch([box("x"), box("x", "side")]))).toMatchObject({ code: "id_in_use", details: { opIndex: 1 } });
    expect(await finish(a.patch([text("title", "Same ID")]))).toMatchObject({ ok: true });
    expect([...layersIn(cells).keys()].sort()).toEqual(["a", "b", "hero", "row", "title"]);
    const long = "l".repeat(64);
    const { value } = await finish(a.patch([box(long)]));
    expect(value.ids[long]).toMatch(/^l{51}-[0-9a-z]{12}$/);
  });
});

describe("one call", () => {
  it("does not store the instances if the storage refuses their component, because nobody would see the change", async () => {
    const cells = new MemoryCells();
    let isFull = false;
    const a = await openPage(cells, "a", (storage) => ({ ...storage, set: (key, value, options) => (isFull && key === SIDE ? Promise.reject(new Error("quota_exceeded")) : storage.set(key, value, options)) }));
    await finish(a.byHand([box("card", "side", ["label"]), { op: "create_component", nodeId: "card" }, { op: "instantiate_component", nodeId: "card", parentId: "hero" }]));
    isFull = true;
    const before = stored(cells, HERO);
    expect(await finish(a.patch([text("label", "Agent")]))).toMatchObject({ code: "not_saved" });
    expect(stored(cells, HERO)).toEqual(before);
  });

  const open = async () => {
    const cells = new MemoryCells();
    return { cells, a: await openPage(cells, "a") };
  };

  it("can make several artboards at once, and change a whole artboard", async () => {
    const { cells, a } = await open();
    const ops = [...Array.from({ length: 6 }, (_, i) => box(`screen-${i}`, "page-1", [`words-${i}`])), ...Array.from({ length: 5 }, (_, i) => link(`words-${i}`, `screen-${i + 1}`))];
    const answer = await finish(a.patch(ops));
    expect(answer).toMatchObject({ ok: true });
    expect(Object.values(answer.value.artboards)).toEqual(Array(6).fill("stored"));
    const { doc } = (await openPage(cells, "fresh")).editor.state;
    expect(doc.pages[0]!.frameIds).toEqual(["hero", "side", ...Array.from({ length: 6 }, (_, i) => answer.value.ids[`screen-${i}`])]);
    expect(problemsOf(doc)).toEqual([]);
    expect(await finish(a.patch([move("b", "row", 0), del("title"), box("new", "row"), { op: "duplicate", nodeId: "row" }, { op: "create_component", nodeId: "row" }]))).toMatchObject({ ok: true });
  });

  it.each<[string, readonly unknown[], RegExp]>([
    ["layers that change places between two artboards", [move("title", "side"), move("other", "hero")], /one direction first/],
    ["new artboards that link to each other", [box("one", "page-1", ["in-one"]), box("two", "page-1", ["in-two"]), link("in-one", "two"), link("in-two", "one")], /set the links with a second call/],
  ])("is refused for %s, with the way to split it", async (_name, ops, advice) => {
    const { cells, a } = await open();
    expect(await finish(a.patch([box("other", "side")]))).toMatchObject({ ok: true });
    const before = JSON.stringify([...cells.cells]);
    expect(await finish(a.patch(ops))).toMatchObject({ code: "split_needed", message: expect.stringMatching(advice) });
    expect(JSON.stringify([...cells.cells])).toBe(before);
    // Split as the answer says, it works.
    for (const half of [ops.slice(0, ops.length / 2), ops.slice(ops.length / 2)]) expect(await finish(a.patch(half))).toMatchObject({ ok: true });
    expect(problemsOf((await openPage(cells, "fresh")).editor.state.doc)).toEqual([]);
  });
});

describe("the person's autosave", () => {
  const styled = (page: Page, color: string) => page.editor.edit([{ op: "update_style", nodeId: "side", styles: { color } }], "Person");
  const isSaved = (cells: MemoryCells, color: string) => layersIn(cells, "side").get("side").styles.color === color;

  it.each(["reads", "writes"])("does not wait for an agent in the same window whose storage is slow: %s", async (kind) => {
    const cells = new MemoryCells();
    let ready = false;
    const hang = <T,>(is: string, key: string, work: () => Promise<T>) => (ready && kind === is && key === HERO ? new Promise<T>(() => {}) : work());
    const page = await openPage(cells, "a", (storage) => ({
      ...storage, getWithRev: (key) => hang("reads", key, () => storage.getWithRev(key)), set: (key, value, options) => hang("writes", key, () => storage.set(key, value, options)),
    }));
    ready = true;
    void page.patch([text("title", "Agent"), link("title", "side")]);
    await tick(10);
    styled(page, "red");
    await tick(3000);
    expect(isSaved(cells, "red")).toBe(true);
    expect(page.editor.state.status).toEqual({ state: "saved" });
  });

  it("does not leave the window behind when the storage refuses an agent while someone else is faster", async () => {
    const cells = new MemoryCells();
    let ready = false;
    const person = await openPage(cells, "person");
    const page = await openPage(cells, "a", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (!ready || key !== HERO) return storage.set(key, value, options);
      expect(await person.byHand([text("title", "News")])).toEqual({ ok: true });
      await wait(50);
      throw new Error("quota_exceeded");
    } }));
    ready = true;
    expect(await finish(page.patch([text("a", "Agent")]))).toMatchObject({ code: "not_saved" });
    await tick(1000);
    expect(page.editor.state.doc.nodes.title!.text).toBe("News");
  });

  it("finds room although the agents of four other windows use up the writes that the host takes from all", async () => {
    const cells = new MemoryCells();
    let taken: number[] = [];
    const shared: Change = (storage) => {
      const count = () => {
        taken = taken.filter((at) => at > Date.now() - 60_000);
        if (taken.length >= 240) throw new Error("rate_limited");
        taken.push(Date.now());
      };
      return {
        ...storage, writesPerMinute: 110, sharedWritesPerMinute: 240, saveDelayMs: 900,
        set: async (...args) => (count(), storage.set(...args)), delete: async (...args) => (count(), storage.delete(...args)),
      };
    };
    const person = await openPage(cells, "person", shared);
    const agents = [];
    for (let i = 0; i < 4; i += 1) agents.push(await openPage(cells, `agent-${i}`, shared));
    let isBusy = true;
    const answers = new Set<string>();
    const work = agents.map(async (page, i) => {
      for (let n = 0; isBusy; n += 1) {
        const answer = await page.patch([{ op: "update_attrs", nodeId: i % 2 ? "side" : "hero", attrs: { [`data-${i}`]: String(n) } }]);
        answers.add(answer.ok ? "ok" : `${answer.code} ${answer.details.reason}`);
        await wait(250);
      }
    });
    for (const color of ["red", "green", "blue", "pink"]) {
      await tick(25_000);
      styled(person, color);
      await tick(3000);
      expect(isSaved(cells, color), color).toBe(true);
    }
    isBusy = false;
    await finish(Promise.all(work));
    expect([...answers].sort()).toEqual(["not_saved rate_limited", "ok"]);
  }, 60_000);

  it("does not run out of writes because agents are busy", async () => {
    const cells = new MemoryCells();
    const page = await openPage(cells, "a", (storage) => ({ ...storage, writesPerMinute: 110, saveDelayMs: 900 }));
    for (let i = 0; i < 27; i += 1) expect(await finish(page.patch([text("title", `A${i}`), { op: "rename", nodeId: "side", name: `B${i}` }]))).toMatchObject({ ok: true });
    styled(page, "red");
    await tick(5000);
    expect(isSaved(cells, "red")).toBe(true);
  });

  it("joins what the person does in the same artboard while the agent's change is stored, without a copy", async () => {
    const cells = new MemoryCells();
    let ready = false;
    const page = await openPage(cells, "a", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (ready && key === HERO) await wait(300);
      return storage.set(key, value, options);
    } }));
    ready = true;
    for (const [i, op] of [move("b", "row", 0), { op: "rename", nodeId: "title", name: "Mine" }, { op: "update_style", nodeId: "hero", styles: { width: 700 } }, del("a"), move("title", "side")].entries()) {
      const call = page.patch([box(`x${i}`), { op: "update_style", nodeId: "b", styles: { opacity: `0.${i + 1}` } }]);
      await tick(100);
      page.editor.edit([op as never], "Person");
      expect(page.editor.state.status.state).not.toBe("saved");
      expect(await finish(call)).toMatchObject({ ok: true });
      await tick(3000);
      expect(page.editor.state.status).toEqual({ state: "saved" });
    }
    const { doc } = (await openPage(cells, "fresh")).editor.state;
    expect(doc.nodes).toMatchObject({ row: { children: ["b"] }, title: { name: "Mine", parentId: "side" }, b: { styles: { opacity: "0.5" } } });
    expect([doc.frames.hero!.width, doc.nodes.a, [0, 1, 2, 3, 4].every((i) => layersIn(cells).has(`x${i}`)), copiesIn(cells)]).toEqual([700, undefined, true, []]);
  });

  it("saves at once when the window closes while an agent is writing", async () => {
    const cells = new MemoryCells();
    let ready = false;
    const page = await openPage(cells, "a", (storage) => ({ ...storage, set: async (key, value, options) => {
      if (ready && key === HERO && value.includes("Agent")) await wait(5000);
      return storage.set(key, value, options);
    } }));
    ready = true;
    void page.patch([text("title", "Agent")]);
    await tick(100);
    page.editor.edit([text("a", "Last words") as never], "Person");
    void page.sync.flush();
    await tick(200);
    expect(layersIn(cells).get("a").text).toBe("Last words");
  });
});

it("keeps the order of a person who wanted the same as an agent that vanished before it wrote anything", async () => {
  const cells = new MemoryCells();
  const person = await openPage(cells, "person");
  const agent = await openPage(cells, "agent", fading(0));
  await tick(10);
  void agent.patch([move("side", "page-1", 0), text("title", "Agent")]);
  await tick(100);
  agent.sync.stop();
  expect(await finish(person.byHand([move("side", "page-1", 0)]))).toEqual({ ok: true });
  await tick(15_000);
  expect(stored(cells, INDEX).pages[0].frameIds).toEqual(["side", "hero"]);
});

it.each<[string, readonly Record<string, unknown>[]]>([
  ["moves it", [move("side", "page-1", 0)]], ["changes it", [{ op: "update_style", nodeId: "side", styles: { color: "#123456" } }]], ["puts something into it", [box("fresh", "side")]],
])("does not say ok to an agent that %s, while only the page list tells that someone else has deleted the artboard", async (_, ops) => {
  const cells = new MemoryCells();
  let isStuck = false;
  const theirs = await openPage(cells, "theirs", (storage) => ({ ...storage, delete: (key, options) => (isStuck ? new Promise(() => {}) : storage.delete(key, options)) }));
  const mine = await openPage(cells, "mine");
  isStuck = true;
  theirs.editor.edit([{ op: "delete", nodeId: "side" }], "Delete");
  await tick(3000);
  expect([stored(cells, INDEX).deletedFrames, cells.cells.get(SIDE)!.value === null]).toEqual([["side"], false]);
  const answer = await finish(mine.patch(ops as never));
  expect(answer).toMatchObject({ ok: false });
  expect(["conflict", "not_found"]).toContain(answer.code);
  await tick(20_000);
  expect((await openPage(cells, "fresh")).editor.state.doc.frames.side).toBeUndefined();
});
