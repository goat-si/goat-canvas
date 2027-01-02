import { type Answer, embeddedPair, type Pair, standalonePair } from "./pair.ts";
import { expect, test } from "./support.ts";

const ROUNDS = 10;
const HERO = "demo-hero";
const box = (id: string, parentId = HERO) => ({ op: "insert", parentId, node: { id, tag: "div", name: id, styles: { width: 8, height: 8 } } });
const both = (pair: Pair, one: readonly unknown[], two: readonly unknown[]) => {
  const at = Date.now() + 40;
  return Promise.all([one, two].map((ops, side) => pair.call(side, "patch_layers", { ops }, at)));
};
/** What an ID was before Canvas gave it an ending. */
const chosen = (id: string) => id.replace(/-[0-9a-z]{12}$/, "");
/** The stored layers of an artboard by the IDs that the agents have chosen. */
const layers = async (pair: Pair, frameId = HERO): Promise<Map<string, any>> => new Map(((await pair.stored(`canvas/frame/${frameId}`))?.nodes ?? []).map((node: any) => [chosen(node.id), node]));
const layer = (pair: Pair, view: Pair["views"][number], id: string) => view.locator(`[data-layer-id="${pair.ids.of(id)}"]`);
const said = (answers: readonly Answer[]) => JSON.stringify(answers.map(({ ok, code, message }) => ({ ok, code, message })));
/** Every window shows the same layers in the artboard as the storage has. */
const agree = (pair: Pair, frameId = HERO) => expect(async () => {
  const stored = [...(await layers(pair, frameId)).values()].map(({ id }) => id).sort();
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
        // A normal save takes a moment too. Without one the second call can start when the first is already done and shown.
        if (speed === "slow") await pair.slow(place === "embedded" ? { min: 40, max: 220 } : { min: 200, max: 700 });
        else await pair.slow(place === "embedded" ? { min: 5, max: 15 } : { min: 20, max: 60 });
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
        await expect(layer(pair, pair.views[1]!, "shared")).toHaveText("Start");
        let oneAfterTheOther = 0;
        for (let round = 0; round < ROUNDS; round += 1) {
          const color = `#0000${10 + round}`;
          const apart = await both(pair, [{ op: "update_style", nodeId: "shared", styles: { color } }], [{ op: "update_style", nodeId: "shared", styles: { opacity: `0.${10 + round}` } }]);
          expect(apart.map((answer) => answer.ok), said(apart)).toEqual([true, true]);
          expect((await layers(pair)).get("shared").styles).toMatchObject({ color, opacity: `0.${10 + round}` });
          const texts = [`One ${round}`, `Two ${round}`];
          const same = await both(pair, [{ op: "update_text", nodeId: "shared", text: texts[0] }], [{ op: "update_text", nodeId: "shared", text: texts[1] }]);
          const { text } = (await layers(pair)).get("shared");
          // On a busy machine the second call can start when its window already shows the first text. Then it may replace it.
          if (same.every((answer) => answer.ok)) {
            oneAfterTheOther += 1;
            expect(texts).toContain(text);
          } else for (const [side, answer] of same.entries()) {
            if (answer.ok) expect(text, said(same)).toBe(texts[side]);
            else expect(answer).toMatchObject({ code: "conflict", message: expect.stringContaining("currentRev") });
          }
          expect(same.some((answer) => answer.ok), said(same)).toBe(true);
          for (const view of pair.views) await expect(layer(pair, view, "shared")).toHaveText(text);
        }
        expect(oneAfterTheOther).toBeLessThan(ROUNDS / 2);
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

      test("changes of two artboards at once both stay as a whole, and nothing is left behind", async ({ page, context }) => {
        const pair = await open({ page, context });
        for (let round = 0; round < ROUNDS; round += 1) {
          const ops = (who: string) => [box(`${who}-a-${round}`), box(`${who}-b-${round}`, "demo-pricing")];
          const answers = await both(pair, ops("one"), ops("two"));
          const [hero, pricing] = [await layers(pair), await layers(pair, "demo-pricing")];
          expect(answers.map((answer) => answer.ok), said(answers)).toEqual([true, true]);
          for (const { value } of answers) expect(value.artboards).toEqual({ [HERO]: "stored", "demo-pricing": "stored" });
          for (const who of ["one", "two"]) expect([hero.has(`${who}-a-${round}`), pricing.has(`${who}-b-${round}`)], who).toEqual([true, true]);
        }
        for (const frameId of [HERO, "demo-pricing"]) await agree(pair, frameId);
        await noCopies(pair);
      });

      test("the same ID, chosen by both at the same moment for different artboards, gives two layers", async ({ page, context }) => {
        const pair = await open({ page, context });
        for (let round = 0; round < ROUNDS; round += 1) {
          const answers = await both(pair, [box(`same-${round}`)], [box(`same-${round}`, "demo-pricing")]);
          expect(answers.map((answer) => answer.ok), said(answers)).toEqual([true, true]);
          const ids = answers.map(({ value }) => value.ids[`same-${round}`]);
          expect(new Set(ids).size).toBe(2);
          for (const id of ids) expect(chosen(id)).toBe(`same-${round}`);
          expect([(await layers(pair)).get(`same-${round}`)?.id, (await layers(pair, "demo-pricing")).get(`same-${round}`)?.id]).toEqual(ids);
        }
        for (const frameId of [HERO, "demo-pricing"]) await agree(pair, frameId);
        await noCopies(pair);
      });

      test("an insert against the delete of its parent: one of them happens, and the other agent hears of the conflict", async ({ page, context }) => {
        const pair = await open({ page, context });
        let oneAfterTheOther = 0;
        for (let round = 0; round < ROUNDS; round += 1) {
          const [parent, child] = [`parent-${round}`, `child-${round}`];
          expect(await pair.call(round % 2, "patch_layers", { ops: [box(parent)] })).toMatchObject({ ok: true });
          for (const view of pair.views) await expect(layer(pair, view, parent)).toHaveCount(1);
          const [insert, remove] = await both(pair, [box(child, parent)], [{ op: "delete", nodeId: parent }]) as [Answer, Answer];
          const stored = await layers(pair);
          // The delete started when its window already showed the new layer.
          if (insert.ok && remove.ok) {
            oneAfterTheOther += 1;
            expect([stored.has(parent), stored.has(child)]).toEqual([false, false]);
            continue;
          }
          expect([insert.ok, remove.ok].filter(Boolean), said([insert, remove])).toHaveLength(1);
          expect([stored.has(parent), stored.has(child)], said([insert, remove])).toEqual([insert.ok, insert.ok]);
          const loser = insert.ok ? remove : insert;
          expect(loser).toMatchObject({ code: "conflict", message: expect.stringContaining("currentRev") });
        }
        expect(oneAfterTheOther).toBeLessThan(ROUNDS / 2);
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

  for (const input of ["inline", "inspector"] as const) {
    test(`a person's unfinished words win over an agent, ${input}, ${place}`, async ({ page, context }) => {
      const pair = place === "embedded" ? await embeddedPair(page) : await standalonePair(context);
      const [view] = pair.views as [Pair["views"][number], Pair["views"][number]];
      const { value } = await pair.call(0, "find_layers", { query: "Choose Team", tag: "button" });
      const { id, frameId } = value.layers[0];
      const target = view.locator(`[data-layer-id="${id}"]`);
      if (input === "inline") await target.dblclick();
      else await target.click({ modifiers: ["ControlOrMeta"] });
      const field = input === "inline" ? target : view.getByRole("textbox", { name: "Text content" });
      await field.fill("My own words");
      const text = (next: string) => ({ ops: [{ op: "update_text", nodeId: id, text: next }] });
      expect(await pair.call(0, "patch_layers", text("Agent"))).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("typing") });
      // Everything else in the same layer stays open to the agent.
      expect(await pair.call(0, "patch_layers", { ops: [{ op: "update_style", nodeId: id, styles: { opacity: "0.9" } }] })).toMatchObject({ ok: true });
      await (input === "inline" ? field.press("Enter") : field.press("Tab"));
      expect(await pair.call(0, "patch_layers", text("Agent"))).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("currentRev") });
      await expect.poll(async () => (await layers(pair, frameId)).get(id)).toMatchObject({ text: "My own words", styles: { opacity: "0.9" } });
      for (const window of pair.views) await expect(window.locator(`[data-layer-id="${id}"]`)).toHaveText("My own words");
      await noCopies(pair);
      // The agent can read the words now, and replace them on purpose.
      await expect(view.getByTestId("save-status")).toHaveText("Saved");
      expect(await pair.call(0, "patch_layers", text("Agreed"))).toMatchObject({ ok: true });
    });
  }

  test.describe(`a person types in one window while an agent works in the other, ${place}`, () => {
    test.setTimeout(150_000);
    const open = async ({ page, context }: { page: import("@playwright/test").Page; context: import("@playwright/test").BrowserContext }, speed: "normal" | "slow" = "normal") => {
      const pair = place === "embedded" ? await embeddedPair(page) : await standalonePair(context);
      await pair.slow(speed === "slow" ? { min: 100, max: 400 } : { min: 5, max: 30 });
      expect(await pair.call(1, "patch_layers", { ops: [{ op: "insert", parentId: HERO, index: 0, node: { id: "note-row", tag: "div", name: "Row", children: [{ id: "note", tag: "p", name: "Note", text: "Start", styles: { width: 400, height: 40 } }] } }] })).toMatchObject({ ok: true });
      const [mine, other] = pair.views as [Pair["views"][number], Pair["views"][number]];
      await expect(layer(pair, mine, "note")).toHaveText("Start");
      await expect(layer(pair, other, "note")).toHaveText("Start");
      return { pair, mine, other, note: layer(pair, mine, "note") };
    };
    const text = (value: string, nodeId = "note") => ({ op: "update_text", nodeId, text: value });
    const agent = async (pair: Pair, ...ops: unknown[]) => {
      const answer = await pair.call(1, "patch_layers", { ops });
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      return answer;
    };
    /** What is selected in the open editor, as offsets. */
    const range = (note: import("@playwright/test").Locator) => note.evaluate((element) => {
      const root = element.getRootNode() as ShadowRoot & { getSelection?: () => Selection | null };
      const selection = (root.getSelection?.() ?? getSelection())!;
      return [selection.anchorOffset, selection.focusOffset, root.activeElement === element];
    });
    const select = (note: import("@playwright/test").Locator, from: number, to: number) => note.evaluate((element, [start, end]) => {
      const root = element.getRootNode() as ShadowRoot & { getSelection?: () => Selection | null };
      (root.getSelection?.() ?? getSelection())!.setBaseAndExtent(element.firstChild!, start!, element.firstChild!, end!);
    }, [from, to]);

    for (const speed of ["normal", "slow"] as const) {
      test(`the person's words win and stay in the document, and undo leads to the agent's, ${speed} saves`, async ({ page, context }) => {
        const { pair, mine, other, note } = await open({ page, context }, speed);
        for (let round = 0; round < ROUNDS; round += 1) {
          await note.dblclick();
          await note.fill(`Person ${round}`);
          // Every second time the words are finished at the same moment as the agent's change is saved.
          const answer = round % 2 ? agent(pair, text(`Agent ${round}`)) : Promise.resolve(await agent(pair, text(`Agent ${round}`)));
          if (round % 2 === 0) await expect(layer(pair, other, "note")).toHaveText(`Agent ${round}`);
          await expect(note).toHaveText(`Person ${round}`);
          await expect(note).toHaveAttribute("data-goat-editing", "");
          await note.press("Enter");
          const { value } = await answer;
          for (const view of pair.views) await expect(layer(pair, view, "note")).toHaveText(`Person ${round}`);
          await expect.poll(async () => (await layers(pair)).get("note").text).toBe(`Person ${round}`);
          const late = await pair.call(1, "patch_layers", { ops: [text("Too late")], expectedRev: value.rev[HERO] });
          expect(late).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("currentRev") });
        }
        await expect(mine.getByTestId("save-status")).toHaveText("Saved");
        await agent(pair, text("The agent's last word"));
        await expect(note).toHaveText("The agent's last word");
        await note.dblclick();
        await note.fill("Mine");
        await agent(pair, text("Seen by nobody yet"));
        await note.press("Enter");
        await expect(note).toHaveText("Mine");
        await note.press("ControlOrMeta+z");
        await expect(note).toHaveText("Seen by nobody yet");
        await expect.poll(async () => (await layers(pair)).get("note").text).toBe("Seen by nobody yet");
        await noCopies(pair);
      });
    }

    for (const input of ["inline", "inspector"] as const) {
      test(`the open editor keeps its words, its cursor and its selection, ${input}`, async ({ page, context }) => {
        const { pair, mine, note } = await open({ page, context });
        if (input === "inline") await note.dblclick();
        else await note.click({ modifiers: ["ControlOrMeta"] });
        const field = input === "inline" ? note : mine.getByRole("textbox", { name: "Text content" });
        await field.fill("Some words of mine");
        const at = () => (input === "inline" ? range(note) : field.evaluate((element: HTMLTextAreaElement) => [element.selectionStart, element.selectionEnd, document.activeElement === element]));
        if (input === "inline") await select(note, 5, 10);
        else await field.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(5, 10));
        // The text itself, its look, a lock, new neighbours, a new order around it, and everything above it.
        await agent(pair, text("Agent"), { op: "update_style", nodeId: "note", styles: { color: "#ff0000" } }, { op: "toggle", nodeId: "note", locked: true });
        await agent(pair, { op: "insert", parentId: "note-row", index: 0, node: { id: "before", tag: "p", text: "Before" } }, { op: "insert", parentId: "note-row", node: { id: "after", tag: "p", text: "After" } });
        await agent(pair, { op: "move", nodeId: "after", parentId: "note-row", index: 0 }, { op: "move", nodeId: "before", parentId: "note-row" }, { op: "move", nodeId: "note-row", parentId: HERO });
        await expect(mine.locator(`[data-layer-id="${pair.ids.of("note-row")}"] > *`).first()).toHaveAttribute("data-layer-id", pair.ids.of("after"));
        await expect(mine.locator(`[data-layer-id="${pair.ids.of("note-row")}"] > *`).last()).toHaveAttribute("data-layer-id", pair.ids.of("before"));
        await expect(mine.locator(`[data-layer-id="${HERO}"] > *`).last()).toHaveAttribute("data-layer-id", pair.ids.of("note-row"));
        await expect(note).toHaveCSS("color", "rgb(255, 0, 0)");
        // And what would take its place away waits.
        await agent(pair, { op: "move", nodeId: "note-row", parentId: "demo-pricing" });
        await pair.call(1, "find_layers", { query: "Note" });
        await page.waitForTimeout(500);
        expect(await at()).toEqual([5, 10, true]);
        await field.pressSequentially("things");
        if (input === "inline") await expect(note).toHaveText("Some things of mine");
        else await expect(field).toHaveValue("Some things of mine");
        await (input === "inline" ? field.press("Enter") : field.press("Tab"));
        await expect.poll(async () => (await layers(pair, "demo-pricing")).get("note")).toMatchObject({ text: "Some things of mine", locked: true });
        for (const view of pair.views) await expect(view.locator('[data-frame-id="demo-pricing"]').locator(`[data-layer-id="${pair.ids.of("note")}"]`)).toHaveText("Some things of mine");
        await noCopies(pair);
      });
    }

    test("a Hangul composition goes on while changes arrive", async ({ page, context }) => {
      const { pair, mine, note } = await open({ page, context });
      const target = place === "embedded" ? page : mine as import("@playwright/test").Page;
      await target.bringToFront();
      await note.dblclick();
      await note.evaluate((element) => {
        (window as any).composed = [];
        for (const type of ["compositionstart", "compositionend", "blur"]) element.addEventListener(type, () => (window as any).composed.push(type));
      });
      const input = await target.context().newCDPSession(target);
      await input.send("Input.imeSetComposition", { text: "한그", selectionStart: 2, selectionEnd: 2 });
      await agent(pair, text("Agent"), { op: "update_style", nodeId: "note", styles: { color: "#ff0000" } }, { op: "insert", parentId: "note-row", index: 0, node: { id: "before", tag: "p", text: "Before" } });
      await expect(layer(pair, mine, "before")).toHaveText("Before");
      await expect(note).toHaveCSS("color", "rgb(255, 0, 0)");
      await agent(pair, { op: "delete", nodeId: "before" }, { op: "move", nodeId: "note", parentId: HERO });
      await page.waitForTimeout(500);
      await expect(note).toHaveText("한그");
      expect(await note.evaluate(() => (window as any).composed)).toEqual(["compositionstart"]);
      await input.send("Input.insertText", { text: "한글" });
      await expect(note).toHaveText("한글");
      await note.press("Enter");
      await expect.poll(async () => (await layers(pair)).get("note")).toMatchObject({ text: "한글", parentId: HERO });
      await noCopies(pair);
    });

    for (const what of ["layer", "artboard"] as const) {
      test(`if an agent deletes the ${what}, the editor stays open, the words are kept in one copy, and the window says so`, async ({ page, context }) => {
        const { pair, mine, other, note } = await open({ page, context });
        await note.dblclick();
        await note.fill("Half a wo");
        await agent(pair, { op: "delete", nodeId: what === "layer" ? "note" : HERO });
        await expect(layer(pair, other, "note")).toHaveCount(0);
        await page.waitForTimeout(500);
        await expect(note).toHaveAttribute("data-goat-editing", "");
        await note.press("End");
        await note.pressSequentially("rd");
        await expect(note).toHaveText("Half a word");
        await note.press("Enter");
        await expect(mine.getByTestId("conflict")).toBeVisible();
        await expect(note).toHaveCount(0);
        const copies = await pair.keys("conflict/");
        expect(copies).toHaveLength(1);
        expect((await pair.stored(copies[0]!)).nodes.find((node: any) => chosen(node.id) === "note").text).toBe("Half a word");
        await expect(other.getByTestId("conflict")).toHaveCount(0);
        await mine.getByRole("button", { name: "Put mine next to it" }).click();
        for (const view of pair.views) await expect(view.getByText("Half a word")).toHaveCount(1);
      });
    }
  });

  test(`two people in one artboard: both edits stay, without a copy, ${place}`, async ({ page, context }) => {
    const pair = place === "embedded" ? await embeddedPair(page) : await standalonePair(context);
    const words = [["Choose Team", "From the left"], ["Talk to sales", "From the right"]] as const;
    const found = (await pair.call(0, "find_layers", { frameId: "demo-pricing", query: "", tag: "button" })).value.layers as { id: string; text: string }[];
    const others = (await pair.call(0, "find_layers", { frameId: "demo-pricing", query: "", tag: "h2" })).value.layers as { id: string }[];
    const ids = [found[0]!.id, (others[0] ?? found[1])!.id];
    for (const side of [0, 1]) {
      const target = pair.views[side]!.locator(`[data-layer-id="${ids[side]}"]`);
      await target.dblclick();
      await target.fill(words[side]![1]);
    }
    await Promise.all([0, 1].map((side) => pair.views[side]!.locator(`[data-layer-id="${ids[side]}"]`).dispatchEvent("keydown", { key: "Enter" })));
    for (const view of pair.views) for (const side of [0, 1]) await expect(view.locator(`[data-layer-id="${ids[side]}"]`)).toHaveText(words[side]![1]);
    for (const view of pair.views) await expect(view.getByTestId("save-status")).toHaveText("Saved");
    const stored = await layers(pair, "demo-pricing");
    expect(ids.map((id) => stored.get(id).text)).toEqual(words.map(([, text]) => text));
    await noCopies(pair);
  });
}

for (const place of ["embedded", "standalone"] as const) {
  test.describe(`an agent's window that closes in the middle of a change, ${place}`, () => {
    test.setTimeout(90_000);
    const open = async ({ page, context }: { page: import("@playwright/test").Page; context: import("@playwright/test").BrowserContext }) => {
      const pair = place === "embedded" ? await embeddedPair(page) : await standalonePair(context);
      await pair.slow({ min: 150, max: 150 });
      return pair;
    };
    /** In a plain browser a tab that closes right after its write has no time to tell the others. They hear of it when they load again. */
    const retell = async (view: Pair["views"][number]) => void (place === "standalone" && await (view as import("@playwright/test").Page).reload());

    test("leaves each artboard as a whole or not at all, and the person's edit stays", async ({ page, context }) => {
      const pair = await open({ page, context });
      const words = (await pair.call(0, "find_layers", { frameId: "demo-pricing", query: "", tag: "button" })).value.layers[0] as { id: string };
      const ops = [HERO, "demo-pricing"].map((nodeId) => ({ op: "update_style", nodeId, styles: { color: "#123456" } }));
      void pair.call(0, "patch_layers", { ops: [...ops, box("left-over"), box("left-over-2", "demo-pricing")] }).catch(() => undefined);
      /** What is stored of the change in each artboard: the colour and the new layer. */
      const parts = async () => {
        const [hero, pricing] = [await layers(pair), await layers(pair, "demo-pricing")];
        return [[hero.get(HERO).styles.color === "#123456", hero.has("left-over")], [pricing.get("demo-pricing").styles.color === "#123456", pricing.has("left-over-2")]];
      };
      await expect.poll(async () => (await parts()).flat().includes(true), { intervals: [10] }).toBe(true);
      await pair.close(0);
      await pair.slow({ min: 0, max: 4 });
      // The other window belongs to a person. They edit the same artboard at once, and need not wait.
      const view = pair.views[1]!;
      const target = view.locator(`[data-layer-id="${words.id}"]`);
      await target.dblclick();
      await target.fill("Typed meanwhile");
      await target.dispatchEvent("keydown", { key: "Enter" });
      await expect.poll(async () => (await layers(pair, "demo-pricing")).get(words.id).text, { timeout: 4000 }).toBe("Typed meanwhile");
      const after = await parts();
      for (const [color, added] of after) expect(color, JSON.stringify(after)).toBe(added);
      // Nothing is taken back later.
      await page.waitForTimeout(7000);
      expect(await parts()).toEqual(after);
      await retell(view);
      await expect(target).toHaveText("Typed meanwhile");
      await agree(Object.assign({ ...pair }, { views: [view] }));
      expect(await pair.call(1, "patch_layers", { ops: [box("next"), box("next-2", "demo-pricing")] })).toMatchObject({ ok: true });
      expect(await pair.keys("conflict/")).toEqual([]);
      expect(await pair.keys("lock/")).toEqual([]);
      await expect(view.getByTestId("save-status")).toHaveText("Saved");
    });

    test("shows a layer once that was on its way to another artboard", async ({ page, context }) => {
      const pair = await open({ page, context });
      const { id } = (await pair.call(0, "find_layers", { frameId: "demo-pricing", query: "", tag: "button" })).value.layers[0] as { id: string };
      const homes = async () => [(await layers(pair)).has(id), (await layers(pair, "demo-pricing")).has(id)];
      void pair.call(0, "patch_layers", { ops: [{ op: "move", nodeId: id, parentId: HERO }] }).catch(() => undefined);
      await expect.poll(async () => (await homes())[0], { intervals: [10] }).toBe(true);
      await pair.close(0);
      await pair.slow({ min: 0, max: 4 });
      const view = pair.views[1]!;
      // The second write may have left the window already. At no time is the layer in neither artboard.
      expect((await homes())[0]).toBe(true);
      await retell(view);
      await expect(view.locator(`[data-frame-id="${HERO}"] [data-layer-id="${id}"]`)).toHaveCount(1);
      await expect(view.locator(`[data-layer-id="${id}"]`)).toHaveCount(1);
      // Whoever stores the old artboard next takes the layer out of it.
      expect(await pair.call(1, "patch_layers", { ops: [box("next", "demo-pricing")] })).toMatchObject({ ok: true });
      await expect.poll(homes).toEqual([true, false]);
      expect(await pair.keys("conflict/")).toEqual([]);
    });
  });
}

test("a save that takes too long is answered as not confirmed within GOAT's limit, and arrives once", async ({ page }) => {
  test.setTimeout(90_000);
  const pair = await embeddedPair(page);
  const patch = async (...ops: readonly unknown[]) => {
    const start = Date.now();
    const answer = await pair.call(0, "patch_layers", { ops });
    expect(Date.now() - start).toBeLessThan(12_000);
    return answer;
  };
  // The change is stored after 5.5 seconds, but the answer takes 11.
  await pair.slow({ min: 5500, max: 5500 });
  expect(await patch(box("late"))).toMatchObject({ ok: false, code: "unconfirmed" });
  await pair.slow({ min: 0, max: 4 });
  for (const view of pair.views) await expect(view.locator('[data-layer-id^="late-"]')).toHaveCount(1, { timeout: 15_000 });
  expect((await layers(pair)).has("late")).toBe(true);
  // A change of two artboards looks at both first. Here the time is over before anything was sent, so nothing may arrive later either.
  await pair.slow({ min: 6000, max: 6000 });
  expect(await patch(box("never"), box("never-2", "demo-pricing"))).toMatchObject({ ok: false, code: "not_saved" });
  await pair.slow({ min: 0, max: 4 });
  await page.waitForTimeout(8000);
  expect([(await layers(pair)).has("never"), (await layers(pair, "demo-pricing")).has("never-2")]).toEqual([false, false]);
  expect(await pair.call(0, "patch_layers", { ops: [box("after")] })).toMatchObject({ ok: true });
  await noCopies(pair);
});
