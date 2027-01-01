import { type Answer, embeddedPair, type Pair, standalonePair } from "./pair.ts";
import { expect, test } from "./support.ts";

const ROUNDS = 10;
const HERO = "demo-hero";
const box = (id: string, parentId = HERO) => ({ op: "insert", parentId, node: { id, tag: "div", name: id, styles: { width: 8, height: 8 } } });
const both = (pair: Pair, one: readonly unknown[], two: readonly unknown[]) => Promise.all([one, two].map((ops, side) => pair.call(side, "patch_layers", { ops })));
const layers = async (pair: Pair, frameId = HERO): Promise<Map<string, any>> => new Map(((await pair.stored(`canvas/frame/${frameId}`))?.nodes ?? []).map((node: any) => [node.id, node]));
const said = (answers: readonly Answer[]) => JSON.stringify(answers.map(({ ok, code, message }) => ({ ok, code, message })));
/** Every window shows the same layers in the artboard as the storage has. */
const agree = (pair: Pair, frameId = HERO) => expect(async () => {
  const stored = [...(await layers(pair, frameId)).keys()].sort();
  for (const view of pair.views) expect(await view.locator(`[data-frame-id="${frameId}"] [data-layer-id]`).evaluateAll((items) => items.map((item) => item.getAttribute("data-layer-id")).sort())).toEqual(stored);
}).toPass();
const noCopies = async (pair: Pair) => {
  expect(await pair.keys("conflict/"), "conflict copies").toEqual([]);
  for (const view of pair.views) await expect(view.getByTestId("conflict")).toHaveCount(0);
};

for (const place of ["embedded", "standalone"] as const) {
  for (const speed of ["normal", "slow"] as const) {
    test.describe(`two agents, ${place}, ${speed} saves`, () => {
      test.setTimeout(150_000);
      const open = async ({ page, context }: { page: import("@playwright/test").Page; context: import("@playwright/test").BrowserContext }) => {
        const pair = place === "embedded" ? await embeddedPair(page) : await standalonePair(context);
        if (speed === "slow") await pair.slow(place === "embedded" ? { min: 40, max: 220 } : { min: 200, max: 700 });
        return pair;
      };

      test("inserts into the same artboard both stay, and are stored when the answer comes", async ({ page, context }) => {
        const pair = await open({ page, context });
        for (let round = 0; round < ROUNDS; round += 1) {
          const answers = await both(pair, [box(`one-${round}`)], [box(`two-${round}`)]);
          const stored = await layers(pair);
          expect(answers.map((answer) => answer.ok), said(answers)).toEqual([true, true]);
          expect([`one-${round}`, `two-${round}`].filter((id) => !stored.has(id)), `missing in the storage after round ${round}`).toEqual([]);
        }
        await agree(pair);
        expect((await layers(pair)).size).toBeGreaterThanOrEqual(2 * ROUNDS);
        await noCopies(pair);
      });

      test("edits of the same layer: different fields both stay, and the same field has one winner who is told so", async ({ page, context }) => {
        const pair = await open({ page, context });
        expect(await pair.call(0, "patch_layers", { ops: [{ op: "insert", parentId: HERO, node: { id: "shared", tag: "p", name: "Shared", text: "Start" } }] })).toMatchObject({ ok: true });
        await expect(pair.views[1]!.locator('[data-layer-id="shared"]')).toHaveText("Start");
        for (let round = 0; round < ROUNDS; round += 1) {
          const color = `#0000${10 + round}`;
          const apart = await both(pair, [{ op: "update_style", nodeId: "shared", styles: { color } }], [{ op: "update_style", nodeId: "shared", styles: { opacity: `0.${10 + round}` } }]);
          expect(apart.map((answer) => answer.ok), said(apart)).toEqual([true, true]);
          expect((await layers(pair)).get("shared").styles).toMatchObject({ color, opacity: `0.${10 + round}` });
          const texts = [`One ${round}`, `Two ${round}`];
          const same = await both(pair, [{ op: "update_text", nodeId: "shared", text: texts[0] }], [{ op: "update_text", nodeId: "shared", text: texts[1] }]);
          const { text } = (await layers(pair)).get("shared");
          for (const [side, answer] of same.entries()) {
            if (answer.ok) expect(text, said(same)).toBe(texts[side]);
            else expect(answer).toMatchObject({ code: "conflict", message: expect.stringContaining("currentRev") });
          }
          expect(same.some((answer) => answer.ok), said(same)).toBe(true);
          for (const view of pair.views) await expect(view.locator('[data-layer-id="shared"]')).toHaveText(text);
        }
        await noCopies(pair);
      });

      test("edits of different artboards do not disturb each other", async ({ page, context }) => {
        const pair = await open({ page, context });
        for (let round = 0; round < ROUNDS; round += 1) {
          const answers = await both(pair, [box(`one-${round}`)], [box(`two-${round}`, "demo-pricing")]);
          const [hero, pricing] = [await layers(pair), await layers(pair, "demo-pricing")];
          expect(answers.map((answer) => answer.ok), said(answers)).toEqual([true, true]);
          expect([hero.has(`one-${round}`), pricing.has(`two-${round}`)], `stored after round ${round}`).toEqual([true, true]);
        }
        await agree(pair);
        await agree(pair, "demo-pricing");
        await noCopies(pair);
      });

      test("an insert against the delete of its parent: one of them happens, and the other agent hears of the conflict", async ({ page, context }) => {
        const pair = await open({ page, context });
        for (let round = 0; round < ROUNDS; round += 1) {
          const [parent, child] = [`parent-${round}`, `child-${round}`];
          expect(await pair.call(round % 2, "patch_layers", { ops: [box(parent)] })).toMatchObject({ ok: true });
          for (const view of pair.views) await expect(view.locator(`[data-layer-id="${parent}"]`)).toHaveCount(1);
          const [insert, remove] = await both(pair, [box(child, parent)], [{ op: "delete", nodeId: parent }]) as [Answer, Answer];
          const stored = await layers(pair);
          expect([insert.ok, remove.ok].filter(Boolean), said([insert, remove])).toHaveLength(1);
          expect([stored.has(parent), stored.has(child)], said([insert, remove])).toEqual([insert.ok, insert.ok]);
          const loser = insert.ok ? remove : insert;
          expect(loser).toMatchObject({ code: "conflict", message: expect.stringContaining("currentRev") });
        }
        await agree(pair);
        await noCopies(pair);
      });
    });
  }

  test(`two windows that open for the first time at once make no conflict copies, ${place}`, async ({ page, context }) => {
    const pair = place === "embedded" ? await embeddedPair(page) : await standalonePair(context);
    expect(await pair.keys("canvas/frame/")).toHaveLength(3);
    await noCopies(pair);
  });
}
