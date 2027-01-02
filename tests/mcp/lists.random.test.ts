import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LayerNode } from "../../src/core/types.ts";
import { ASSET_PREFIX } from "../../src/storage/assets.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { treeProblems } from "../helpers.ts";
import { type Answer, copiesIn, finish, openPage, type Page, slow } from "../page.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SEEDS = Number(process.env.LIST_SEEDS ?? 40);
const FIRST = Number(process.env.LIST_FIRST ?? 1);
const ROUNDS = 8;
const FRAME = "canvas/frame/";
const INDEX = "canvas/index";

interface Write {
  readonly by: string;
  readonly key: string;
  readonly value: string | null;
}
interface Call {
  readonly who: string;
  readonly tool: string;
  readonly ops: readonly any[];
  readonly answer: Answer;
  /** How many writes had reached the storage when the call was made, and when it was answered. */
  readonly span: readonly [number, number];
}

const nodesOf = (value: string | null | undefined): LayerNode[] => (value ? JSON.parse(value).nodes : []);
const tokensOf = (value: string | null | undefined): Record<string, string> => (value && JSON.parse(value).tokens) || {};
const pagesOf = (value: string | null | undefined): { id: string; name: string; frameIds: string[] }[] => (value ? JSON.parse(value).pages : []);
const usedIn = (value: string | null | undefined) => new Set(nodesOf(value).flatMap(({ styles }) => Object.values(styles).flatMap((text) => [...text.matchAll(/\$([\w-]+)/g)].map((found) => found[1]!))));

/** Whether a stored page list shows what the operations ask for. The last one that names a token or a page decides. */
function shows({ tool, ops, answer }: Call, list: string | null | undefined): boolean {
  if (tool === "patch_tokens") {
    const wanted = new Map<string, string | null | true>();
    for (const op of ops) {
      if (op.op === "upsert") wanted.set(op.name, op.value);
      if (op.op === "delete") wanted.set(op.name, null);
      if (op.op === "rename") wanted.set(op.from, null).set(op.to, true);
    }
    const tokens = tokensOf(list);
    return [...wanted].every(([name, value]) => (value === null ? !(name in tokens) : value === true ? name in tokens : tokens[name] === value));
  }
  const pages = pagesOf(list);
  const made: string[] = answer.value?.createdPageIds ?? [];
  const gone = new Set(ops.filter(({ op }) => op === "delete").map(({ pageId }) => pageId));
  return made.every((id) => pages.some((page) => page.id === id)) && ops.every((op) => (op.op === "delete" ? !pages.some(({ id }) => id === op.pageId)
    : op.op === "rename" && !gone.has(op.pageId) ? pages.some(({ id, name }) => id === op.pageId && name === op.name) : true));
}

/**
 * Agents change design tokens, pages and artboards with large images at the same moment, on a storage that answers late, refuses and loses
 * answers. A person works in the same artboards. Every answer must say what is stored, nothing is written after it, and no stored artboard
 * refers to an image that is not there. If only one agent is at work, none refers to a token that is not in the list either.
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("tokens, pages and images are stored as the answer says (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  const valueOf = (key: string) => cells.cells.get(key)?.value ?? null;
  const log: Write[] = [];
  const problems: string[] = [];
  let isAlone = false;
  cells.listeners.add(({ key, source }) => {
    log.push({ by: source, key, value: valueOf(key) });
    const names = tokensOf(valueOf(INDEX));
    for (const [other, { value }] of cells.cells) {
      if (!other.startsWith(FRAME) || !value) continue;
      for (const [, hash, count] of value.matchAll(/goat-asset:\/\/sha256\/([0-9a-f]{64})\?chunks=(\d+)/g)) {
        for (let i = 0; i < Number(count); i += 1) if (!valueOf(`${ASSET_PREFIX}${hash}/${i}`)) problems.push(`${other} without an image after ${key}`);
      }
      if (isAlone) for (const name of usedIn(value)) if (!(name in names) && name !== "color-none" && !loose.has(name)) problems.push(`${other} without $${name} after ${key}`);
    }
  });
  /** Names that were left without a token when several agents worked at the same moment. */
  const loose = new Set<string>();
  let rough = false;
  /** The storage takes so long that not every call is done within its 10 seconds. */
  let sluggish = false;
  /** In some runs a window has so few writes that an image uses them up. */
  const writesPerMinute = random(3) === 0 ? 8 : 110;
  const answered = new Set<string>();
  // The same for every window, because it decides into which pieces an image is cut.
  const limited = (storage: CanvasStorage): CanvasStorage => ({ ...storage, maxValueBytes: 26_000, set: (key, value, options) => (value.length > 26_000 ? Promise.reject(new Error("value_too_large")) : storage.set(key, value, options)) });
  const faulty = (name: string) => (storage: CanvasStorage): CanvasStorage => {
    const write = async <T>(work: () => Promise<T>): Promise<T> => {
      if (rough && random(14) === 0) throw new Error("quota_exceeded");
      // No answer, and nothing was written either.
      if (rough && random(25) === 0) throw new Error("storage_failed");
      if (sluggish) await new Promise((resolve) => setTimeout(resolve, random(2) * random(6000)));
      const result = await work();
      if (rough && random(20) === 0) throw new Error("storage_failed");
      return result;
    };
    const inner = { ...limited(storage), writesPerMinute, set: (key: string, value: string, options?: any) => write(() => limited(storage).set(key, value, options)), delete: (key: string, options?: any) => write(() => storage.delete(key, options)) };
    const far = slow(5, 120, () => random(1000) / 1000)(inner);
    // What was sent before the answer can arrive after it.
    const send = (key: string) => void (answered.has(name) && key.startsWith("canvas/") && problems.push(`${name} writes ${key} after the answer`));
    return { ...far, set: (key, value, options) => (send(key), far.set(key, value, options)), delete: (key, options) => (send(key), far.delete(key, options)) };
  };
  const names = ["one", "two", "three"];
  const pages: Page[] = [];
  for (const name of names) pages.push(await openPage(cells, name, faulty(name)));
  const person = await openPage(cells, "person", (storage) => slow(5, 120, () => random(1000) / 1000)(limited(storage)));
  /** An image of two to five pieces that no other call has. */
  const image = (name: string) => "data:image/png;base64," + name.padEnd(8, "A").repeat(5000 + random(4) * 2500);
  let applied = 0;
  for (let round = 0; round < ROUNDS; round += 1) {
    // Long enough for the writes of a minute, which large images use up.
    await vi.advanceTimersByTimeAsync(20_000);
    const { doc } = (await openPage(cells, "before", limited)).editor.state;
    const ids = Object.keys(doc.nodes);
    const known = Object.keys(doc.tokens ?? {});
    const pick = <T>(list: readonly T[]) => list[random(Math.max(1, list.length))];
    const token = () => pick(known) ?? "color-none";
    const layer = () => pick(ids.filter((id) => !doc.frames[id])) ?? "gone";
    const box = () => pick(ids.filter((id) => doc.nodes[id]!.text === undefined && doc.nodes[id]!.tag !== "img")) ?? "gone";
    const value = () => "#" + (100_000 + random(800_000));
    const derived = ids.filter((id) => doc.nodes[id]!.instanceOf || doc.nodes[id]!.sourceId);
    const call = async (i: number): Promise<Call> => {
      const [part, copy] = [box(), pick(derived) ?? "gone"];
      const id = `n${round}${"abc"[i]!}`;
      const upsert = () => ({ op: "upsert", name: random(2) === 0 ? token() : "color-" + "pqrs"[random(4)]!, value: value() });
      const kinds: readonly (readonly [string, readonly any[]])[] = [
        ["patch_tokens", [upsert()]],
        ["patch_tokens", [upsert(), { op: "upsert", name: "color-" + id, value: value() }]],
        ["patch_tokens", [{ op: "rename", from: token(), to: "color-" + id }]],
        ["patch_tokens", [{ op: "delete", name: token() }]],
        ["patch_tokens", [{ op: "upsert", name: "color-" + id, value: value() }, { op: "delete", name: token(), replaceWith: "color-" + id }]],
        ["patch_pages", [{ op: "create", name: "Page " + id }]],
        ["patch_pages", [{ op: "rename", pageId: pick(doc.pages)!.id, name: "Page " + id }]],
        ["patch_pages", [{ op: "reorder", pageIds: doc.pages.map((page) => page.id).reverse() }]],
        ["patch_pages", [{ op: "create", name: "Page " + id }, { op: "delete", pageId: pick(doc.pages.slice(1))?.id ?? "gone", force: true }]],
        ["patch_layers", [{ op: "insert", parentId: pick(doc.pages)!.id, node: { id, name: id, tag: "div", children: [{ id: id + "x", name: id, tag: "img", attrs: { src: image(id) } }] } }]],
        ["patch_layers", [{ op: "insert", parentId: box(), node: { id, name: id, tag: "img", attrs: { src: image(id) } } }]],
        ["patch_layers", [{ op: "update_style", nodeId: layer(), styles: { color: "$" + token() } }, { op: "update_style", nodeId: layer(), styles: { "background-color": "$" + token() } }]],
        ["patch_layers", [{ op: "create_component", nodeId: part }, { op: "instantiate_component", nodeId: part, parentId: box(), styles: { color: "$" + token() } }]],
        ["patch_layers", [{ op: "update_style", nodeId: copy, styles: { color: "$" + token() } }]],
        ["reset_instance_overrides", [{ nodeId: copy }]],
        ["import_html", [`<div class="p-4">${id}</div>`]],
      ];
      const [tool, ops] = kinds[random(kinds.length)]!;
      const start = log.length;
      answered.delete(names[i]!);
      // The revisions of all artboards say nothing about the names of pages and tokens.
      const guard = tool === "patch_pages" && random(3) === 0 ? { expectedRev: Object.fromEntries(Object.values(pages[i]!.editor.state.doc.frames).map((frame) => [frame.id, frame.rev])) } : {};
      const answer = await pages[i]!.call(tool, tool === "import_html" ? { parentId: box(), html: ops[0] } : tool === "reset_instance_overrides" ? ops[0] : { ops, ...guard });
      answered.add(names[i]!);
      return { who: names[i]!, tool, ops, answer, span: [start, log.length] };
    };
    isAlone = random(3) === 0;
    for (const key of cells.cells.keys()) if (key.startsWith(FRAME)) for (const name of usedIn(valueOf(key))) if (!(name in tokensOf(valueOf(INDEX)))) loose.add(name);
    rough = true;
    sluggish = random(4) === 0;
    const working = isAlone ? [random(3)] : [0, 1, 2];
    const calls = working.map(async (i) => {
      await new Promise((resolve) => setTimeout(resolve, random(150)));
      return call(i);
    });
    const mark = `by-hand-${round}`;
    const painted = layer();
    let isPainted = false;
    if (!isAlone) setTimeout(() => {
      isPainted = Boolean(person.editor.state.doc.nodes[painted]) && Boolean(person.editor.edit([{ op: "update_attrs", nodeId: painted, attrs: { lang: mark } }], "Person"));
    }, random(300));
    const all = await finish(Promise.all(calls), 600_000);
    rough = false;
    sluggish = false;
    await vi.advanceTimersByTimeAsync(30_000);
    const story = () => `round ${round}\n${JSON.stringify(all.map(({ who, tool, ops, answer }) => ({ who, tool, ops, answer: answer.ok ? "ok" : [answer.code, answer.message, answer.details] })), (_, item) => (typeof item === "string" ? item.slice(0, 700) : item), 1)}`;
    expect(problems, story()).toEqual([]);
    for (const item of all) {
      const { who, tool, ops, answer, span } = item;
      const mine = log.slice(...span).filter(({ by, key }) => by === who && key.startsWith("canvas/") && !key.startsWith(ASSET_PREFIX));
      expect(["conflict", "not_saved", "unconfirmed", "partly_saved", "not_found", "invalid_target", "invalid_args", "split_needed", undefined], story()).toContain(answer.code);
      if (answer.ok) applied += 1;
      const lists = mine.filter(({ key }) => key === INDEX);
      if (answer.ok && (tool === "patch_tokens" || tool === "patch_pages")) {
        // Without a write of its own the list was like that already at some moment of the call. And someone else can have done what was
        // left to do after its last one.
        const own = log.findLastIndex((write, i) => i < span[1] && write.by === who && write.key === INDEX);
        const states = lists.length > 0 ? log.slice(own, span[1]).filter(({ key }) => key === INDEX).map((write) => write.value) : [log.slice(0, span[0]).findLast(({ key }) => key === INDEX)?.value, ...log.slice(...span).filter(({ key }) => key === INDEX).map((write) => write.value)];
        expect(states.some((list) => shows(item, list)), `${who} says ok\n${story()}`).toBe(true);
      }
      // A value that someone else has set during the call is not replaced, because the agent cannot have seen it.
      if (answer.ok && tool === "patch_tokens") for (const { op, name, value: wanted } of ops) {
        if (op !== "upsert") continue;
        const at = log.findIndex((write, i) => i >= span[0] && write.by === who && write.key === INDEX);
        let was = tokensOf(log.slice(0, span[0]).findLast(({ key }) => key === INDEX)?.value)[name];
        for (const write of at < 0 ? [] : log.slice(span[0], at)) {
          if (write.key !== INDEX) continue;
          const now = tokensOf(write.value)[name];
          if (now !== was && now !== wanted) expect([name, now], `${who} has replaced a token that it could not know
${story()}`).toEqual([name, wanted]);
          was = now;
        }
      }
      if (answer.ok && tool === "patch_pages") for (const { op, name, pageId } of ops) {
        const at = log.findIndex((write, i) => i >= span[0] && write.by === who && write.key === INDEX);
        const nameIn = (list: string | null | undefined) => pagesOf(list).find(({ id }) => id === pageId)?.name;
        let was = nameIn(log.slice(0, span[0]).findLast(({ key }) => key === INDEX)?.value);
        for (const write of op !== "rename" || at < 0 ? [] : log.slice(span[0], at)) {
          if (write.key !== INDEX) continue;
          const now = nameIn(write.value);
          if (now !== was && now !== name) expect([pageId, now], `${who} has replaced a page name that it could not know\n${story()}`).toEqual([pageId, name]);
          was = now;
        }
      }
      // Whoever removes a token that a stored artboard uses by then is told.
      const at = log.findLastIndex((write, i) => i < span[1] && write.by === who && write.key === INDEX);
      if (answer.ok && tool === "patch_tokens" && at >= span[0]) {
        const last = new Map(log.slice(0, at + 1).map((write) => [write.key, write.value] as const));
        const gone = ops.flatMap((op) => (op.op === "delete" ? [op.name] : op.op === "rename" ? [op.from] : [])).filter((name) => !(name in tokensOf(last.get(INDEX))) && !loose.has(name));
        const isUsed = [...last].some(([key, text]) => key.startsWith(FRAME) && gone.some((name) => usedIn(text).has(name)));
        if (isUsed) expect(answer.value.warning, `${who} is not told that a token is still used\n${story()}`).toBeTruthy();
      }
      const said: Record<string, string> = (answer.ok ? answer.value.artboards : answer.details?.artboards) ?? {};
      const written = new Set(mine.filter(({ key }) => key.startsWith(FRAME)).map(({ key }) => key.slice(FRAME.length)));
      for (const [id, outcome] of Object.entries(said)) {
        const isSame = outcome === "stored" && !written.has(id) && log.slice(...span).some(({ key }) => key === FRAME + id);
        if (outcome !== "unknown" && !isSame) expect([id, written.has(id)], `${who} says ${outcome}\n${story()}`).toEqual([id, outcome === "stored"]);
      }
      for (const id of written) expect(Object.keys(said), `${who} does not name everything\n${story()}`).toContain(id);
      if (!answer.ok && answer.message!.includes("Nothing was applied")) expect(mine, `${who}\n${story()}`).toEqual([]);
      const list = answer.details?.designTokens ?? answer.details?.pageList;
      // Two agents can want the same here too.
      const isShared = list === "stored" && lists.length === 0 && log.slice(...span).some(({ key }) => key === INDEX);
      if (list && list !== "unknown" && !isShared) expect(lists.length > 0, `${who} says ${list} of the list\n${story()}`).toBe(list === "stored" || list === "partly_stored");
    }
    answered.clear();
    const after = (await openPage(cells, "after", limited)).editor.state.doc;
    const look = ({ pages: list, tokens, nodes }: typeof after) => JSON.stringify([list, Object.entries(tokens ?? {}).sort(), Object.values(nodes).map(({ id, parentId, children, text, styles, attrs }) => [id, parentId, children, text, Object.entries(styles).sort(), Object.entries(attrs).sort()]).sort()]);
    for (const { editor } of [...pages, person]) {
      expect(treeProblems(editor.state.doc)).toEqual([]);
      const shorten = (text: string) => text.replaceAll(/[\w]{200,}/g, "...");
      const [mine, fresh] = [editor.state.doc, after].map((item) => (JSON.parse(look(item)) as unknown[][]).flatMap((part) => part.map((entry) => shorten(JSON.stringify(entry)))));
      expect(mine!.filter((entry) => !fresh!.includes(entry)), `a page shows something else\n${story()}`).toEqual([]);
      expect(fresh!.filter((entry) => !mine!.includes(entry)), `a page lacks something\n${story()}`).toEqual([]);
      expect(editor.state.status.state, story()).toBe("saved");
    }
    // Of two agents at least one hears that the other one has removed what it uses, or used what it removes.
    for (const [key, { value: text }] of cells.cells) if (key.startsWith(FRAME)) for (const name of usedIn(text)) {
      if (name === "color-none" || name in tokensOf(valueOf(INDEX)) || loose.has(name)) continue;
      expect(all.some(({ answer }) => !answer.ok || answer.value.warning), `nobody is told that $${name} is gone
${story()}`).toBe(true);
    }
    const isKept = after.nodes[painted]?.attrs.lang === mark || copiesIn(cells).some((key) => valueOf(key)!.includes(mark));
    const wasStored = log.some(({ by, key, value: text }) => by === "person" && key.startsWith(FRAME) && text?.includes(mark));
    if (isPainted) expect(isKept || (wasStored && !after.nodes[painted]), `the person's note is gone\n${story()}`).toBe(true);
  }
  expect(applied).toBeGreaterThan(0);
});
