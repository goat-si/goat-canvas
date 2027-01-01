import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { treeProblems } from "../helpers.ts";
import { type Answer, finish, openPage, type Page, slow } from "../page.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function generator(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

const SEEDS = Number(process.env.AGENT_SEEDS ?? 30);
const FIRST = Number(process.env.AGENT_FIRST ?? 1);

/**
 * Three pages on one storage that answers late, sometimes loses an answer and sometimes refuses. On each page an agent works,
 * and on two of them a person too. Every answer must be true: what was applied is there, what was refused is not.
 */
it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("answers of three agents beside two people are true (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const bytes = generator(seed * 104_729);
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const view = array as unknown as Uint8Array;
    for (let i = 0; i < view.length; i += 1) view[i] = bytes(256);
    return array;
  });
  const cells = new MemoryCells();
  let rough = false;
  const unreliable = (storage: CanvasStorage): CanvasStorage => {
    const write = async <T>(work: () => Promise<T>): Promise<T> => {
      if (rough && random(25) === 0) throw new Error("quota_exceeded");
      const result = await work();
      if (rough && random(25) === 0) throw new Error("storage_failed");
      return result;
    };
    return slow(5, 160, () => random(1000) / 1000)({ ...storage, set: (key, value, options) => write(() => storage.set(key, value, options)), delete: (key, options) => write(() => storage.delete(key, options)) });
  };
  const pages: Page[] = [];
  for (const name of ["one", "two", "three"]) pages.push(await openPage(cells, name, unreliable));
  rough = true;
  const answers: { readonly id: string; readonly ops: readonly LayerPatchOp[]; readonly answer: Answer }[] = [];
  /** Layers that someone has asked to delete, with everything that was in them on any page. */
  const deleted = new Set<string>();
  const inside = (id: string) => {
    const found = new Set([id]);
    for (const { editor } of pages) {
      const { nodes } = editor.state.doc;
      for (const layer in nodes) for (let at: string | null = layer; at; at = nodes[at]?.parentId ?? null) if (at === id) found.add(layer);
    }
    return found;
  };
  const calls: Promise<void>[] = [];
  for (let i = 0; i < 40; i += 1) {
    const page = pages[random(3)]!;
    const ids = Object.keys(page.editor.state.doc.nodes);
    const pick = () => ids[random(Math.max(1, ids.length))] ?? "page-1";
    const id = `n${seed}-${i}`;
    const marked = { op: "insert", parentId: pick(), node: { tag: "div", name: id, attrs: { title: id } } } as const;
    const remove = { op: "delete", nodeId: pick() } as const;
    const kinds: LayerPatchOp[][] = [
      [marked], [marked], [marked, { op: "insert", parentId: pick(), node: { tag: "div", name: `${id}-b`, attrs: { title: `${id}-b` } } }],
      [{ op: "move", nodeId: pick(), parentId: pick(), index: random(3) }], [{ op: "update_style", nodeId: pick(), styles: { color: `#${100 + i}` } }], [{ ...marked, parentId: "page-1" }], [remove],
    ];
    const ops = kinds[random(kinds.length)]!;
    const person = page !== pages[2] && random(3) === 0;
    if (person) {
      const gone = ops[0] === remove ? inside(remove.nodeId) : null;
      if (page.editor.edit(ops, "Person") && gone) for (const layer of gone) deleted.add(layer);
    } else {
      const gone = ops[0] === remove ? inside(remove.nodeId) : null;
      calls.push(page.patch(ops).then((answer) => {
        answers.push({ id, ops, answer });
        if (gone && (answer.ok || answer.code === "unconfirmed" || answer.code === "partly_saved")) for (const layer of [...gone, ...inside(remove.nodeId)]) deleted.add(layer);
      }));
    }
    await vi.advanceTimersByTimeAsync(random(500));
  }
  await finish(Promise.all(calls), 600_000);
  rough = false;
  await vi.advanceTimersByTimeAsync(120_000);

  const fresh = await openPage(cells, "fresh");
  const { nodes } = fresh.editor.state.doc;
  const shown = (mark: string) => Object.values(nodes).filter((node) => node.attrs.title === mark).length;
  const all = JSON.stringify([...cells.cells].map(([, cell]) => cell.value));
  for (const { ops, answer } of answers) {
    expect(["conflict", "not_saved", "unconfirmed", "partly_saved", "not_found", "invalid_target", undefined], JSON.stringify(answer)).toContain(answer.code);
    const marks = ops.flatMap((op) => (op.op === "insert" && "attrs" in op.node ? [String(op.node.attrs!.title)] : []));
    for (const [n, mark] of marks.entries()) {
      expect(shown(mark), `${mark} is there twice: ${JSON.stringify(answer)}`).toBeLessThanOrEqual(1);
      if (answer.ok && !deleted.has(answer.value.created[n])) expect(shown(mark), `${mark} was applied`).toBe(1);
      if (!answer.ok && answer.code !== "unconfirmed" && answer.code !== "partly_saved") expect(all.includes(`"${mark}"`), `${mark} was refused with ${answer.code}`).toBe(false);
    }
  }
  expect(answers.filter(({ answer }) => answer.ok).length).toBeGreaterThan(5);
  expect(pages[2]!.editor.state.conflicts, "copies in the window that only an agent uses").toEqual([]);
  for (const { editor } of pages) {
    expect(treeProblems(editor.state.doc)).toEqual([]);
    expect(editor.state.status).toEqual({ state: "saved" });
    expect(Object.keys(editor.state.doc.nodes).sort()).toEqual(Object.keys(nodes).sort());
  }
});
