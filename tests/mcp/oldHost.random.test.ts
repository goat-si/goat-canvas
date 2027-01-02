import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryCells } from "../../src/storage/memory.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { type Answer, finish, layersIn, openPage } from "../page.ts";
import { generator } from "../storage/unreliable.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const SEEDS = Number(process.env.OLD_SEEDS ?? 60);
const FIRST = Number(process.env.OLD_FIRST ?? 1);

it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("on a host without revisions, a person and an agent in one window both keep their edits (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const cells = new MemoryCells();
  const late = (ms = 80) => new Promise((resolve) => setTimeout(resolve, random(ms)));
  const hasNotices = seed % 2 === 0;
  const old = (inner: CanvasStorage): CanvasStorage => ({
    ...inner, kind: "goat", optimistic: false,
    onChange: (callback) => (hasNotices ? inner.onChange((event) => void late(200).then(() => callback({ ...event, rev: 0 }))) : () => {}),
    async getWithRev(key) {
      await late();
      const found = await inner.getWithRev(key);
      return found && { value: found.value, rev: 0 };
    },
    async set(key, value) {
      await late();
      await inner.set(key, value);
      await late();
      return { rev: 0 };
    },
    async delete(key) {
      await late();
      const isGone = await inner.delete(key);
      await late();
      return isGone;
    },
  });
  const page = await openPage(cells, "only", old);
  await vi.advanceTimersByTimeAsync(3000);
  const shown = () => page.editor.state.doc.nodes;
  const layers = Object.values(shown()).filter(({ parentId, text }) => parentId && text !== undefined).map(({ id }) => id);
  const person = new Map<string, string>();
  const agent = new Map<string, string>();
  const calls: Promise<Answer>[] = [];
  for (let step = 0; step < 14; step += 1) {
    const id = layers[random(layers.length)]!;
    if (random(2) === 0) {
      const field = ["color", "height", "width"][random(3)]!;
      const value = field === "color" ? `#0000${10 + step}` : `${10 + step}px`;
      page.editor.edit([{ op: "update_style", nodeId: id, styles: { [field]: value } }], "Person");
      person.set(`${id} ${field}`, value);
    } else {
      calls.push(page.patch([{ op: "update_style", nodeId: id, styles: { opacity: `0.${10 + step}` } }]).then((answer) => {
        if (answer.ok) agent.set(`${id} opacity`, `0.${10 + step}`);
        return answer;
      }));
    }
    await vi.advanceTimersByTimeAsync(random(400));
  }
  // Two calls that set the same thing at once: the second one has not seen the first.
  for (const answer of await finish(Promise.all(calls))) expect(answer.ok || answer.code === "conflict", JSON.stringify(answer)).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  const stored = new Map([...layersIn(cells), ...layersIn(cells, "side")]);
  for (const [name, value] of [...person, ...agent]) {
    const [id, field] = name.split(" ") as [string, string];
    expect([shown()[id]!.styles[field], stored.get(id)?.styles[field]], name).toEqual([value, value]);
  }
  expect(page.editor.state.status.state).toBe("saved");
  expect([...cells.cells.keys()].filter((key) => key.startsWith("conflict/"))).toEqual([]);
});
