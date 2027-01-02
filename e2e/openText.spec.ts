import type { Locator, Page } from "@playwright/test";
import { expect, find, layer, open, test, tool } from "./support.ts";

const WORDS = "Words that nobody has stored yet";
const LONG = "a".repeat(20_000) + "TAIL";
const status = (page: Page) => page.getByTestId("save-status");
const textOf = async (page: Page, id: string): Promise<string> => (await tool(page, "read_layers", { id, depth: 0 })).layer.text;

/** What a browser tells a page that is put into the background or brought back. */
const show = (page: Page, state: "hidden" | "visible") => page.evaluate((now) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => now });
  document.dispatchEvent(new Event("visibilitychange"));
}, state);

/** Loads the page again. The old one stays until the new one answers, which gives its last save a moment, as a server does. */
async function reload(page: Page): Promise<void> {
  await page.route("**/", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  await page.reload();
}

/** Both places in which a person types the text of a layer. */
const PLACES: Record<string, (page: Page, id: string) => Promise<Locator>> = {
  async canvas(page, id) {
    await layer(page, id).dblclick();
    await expect(layer(page, id)).toHaveAttribute("data-goat-editing", "");
    return layer(page, id);
  },
  async inspector(page, id) {
    await layer(page, id).click();
    const field = page.getByLabel("Text content");
    await field.click();
    return field;
  },
};

/** Another person types into the layer and finishes. */
async function writeByHand(page: Page, id: string, text: string): Promise<void> {
  await PLACES.inspector!(page, id);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(text);
  await page.keyboard.press("Tab");
  await expect(status(page)).toHaveText("Saved");
}

for (const [place, start] of Object.entries(PLACES)) {
  test(`typed words in the ${place} are not called saved while the editor is open, and loading the page again keeps them`, async ({ page }) => {
    await open(page);
    const { id } = await find(page, "Release notes, drafted");
    const target = await start(page, id);
    await expect(status(page), "opening it changes nothing").toHaveText("Saved");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("W");
    expect(await status(page).textContent()).toBe("Unsaved changes");
    await page.keyboard.type(WORDS.slice(1));
    await page.waitForTimeout(3000);
    expect(await status(page).textContent(), "it stays like that until they are stored").toBe("Unsaved changes");
    await expect(target).toBeFocused();
    await reload(page);
    await expect(layer(page, id)).toHaveText(WORDS);
    await expect(status(page)).toHaveText("Saved");
  });

  test(`Hangul that is still in composition in the ${place} counts as typed, and loading the page again keeps it`, async ({ page, context }) => {
    await open(page);
    const { id } = await find(page, "Release notes, drafted");
    await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    const input = await context.newCDPSession(page);
    await input.send("Input.imeSetComposition", { text: "한그", selectionStart: 2, selectionEnd: 2 });
    expect(await status(page).textContent()).toBe("Unsaved changes");
    await reload(page);
    await expect(layer(page, id)).toHaveText("한그");
  });

  test(`words in the ${place} that another person writes over after they were stored are not called saved, and a copy keeps them`, async ({ page, context }) => {
    await open(page);
    const other = await context.newPage();
    await open(other);
    const { id } = await find(page, "Release notes, drafted");
    await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(WORDS);
    await show(page, "hidden");
    await expect(layer(other, id)).toHaveText(WORDS);
    await writeByHand(other, id, "From another person");
    await expect.poll(() => textOf(page, id)).toBe("From another person");
    await show(page, "visible");
    await expect(status(page)).toHaveText("Unsaved changes");
    await page.getByTestId("viewport").click({ position: { x: 5, y: 5 } });
    await expect(page.getByTestId("conflict")).toBeVisible();
    await expect(status(page)).toHaveText("Saved");
    await reload(page);
    await expect(layer(page, id)).toHaveText("From another person");
    await page.getByRole("button", { name: "Put mine next to it" }).click();
    await expect(page.locator(".artboard").getByText(WORDS)).toBeVisible();
  });

  test(`words in the ${place} that an agent in another window writes over after they were stored come back when they are finished, without a copy`, async ({ page, context }) => {
    await open(page);
    const other = await context.newPage();
    await open(other);
    const { id } = await find(page, "Release notes, drafted");
    await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(WORDS);
    await show(page, "hidden");
    await expect(layer(other, id)).toHaveText(WORDS);
    await tool(other, "patch_layers", { ops: [{ op: "update_text", nodeId: id, text: "From an agent" }] });
    await expect.poll(() => textOf(page, id)).toBe("From an agent");
    await show(page, "visible");
    await expect(status(page)).toHaveText("Unsaved changes");
    await page.getByTestId("viewport").click({ position: { x: 5, y: 5 } });
    await expect(status(page)).toHaveText("Saved");
    await expect(layer(other, id)).toHaveText(WORDS);
    await expect(page.getByTestId("conflict")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(layer(page, id), "the agent's text is one undo away").toHaveText("From an agent");
  });

  for (const [how, op] of Object.entries({ deleted: { op: "delete" }, hidden: { op: "toggle", hidden: true } })) {
    test(`words in the ${place} are in a copy after loading the page again, if the layer was ${how} in another window`, async ({ page, context }) => {
      await open(page);
      const other = await context.newPage();
      await open(other);
      const { id } = await find(page, "Release notes, drafted");
      const target = await start(page, id);
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(WORDS);
      await tool(other, "patch_layers", { ops: [{ ...op, nodeId: id }] });
      await expect(layer(other, id)).toHaveCount(how === "deleted" ? 0 : 1);
      await page.waitForTimeout(1500);
      await expect(target, "the editor stays open").toBeFocused();
      await expect(status(page)).toHaveText("Unsaved changes");
      await reload(page);
      await expect(page.getByTestId("conflict")).toHaveCount(1);
      await page.getByRole("button", { name: "Put mine next to it" }).click();
      await expect(page.locator(".artboard").getByText(WORDS)).toBeVisible();
    });
  }

  test(`words in the ${place} are stored when the page is hidden, as one undo step`, async ({ page }) => {
    await open(page);
    const { id } = await find(page, "Release notes, drafted");
    const before = await textOf(page, id);
    await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(WORDS);
    expect(await textOf(page, id)).toBe(before);
    await show(page, "hidden");
    expect(await textOf(page, id)).toBe(WORDS);
    await expect(status(page)).toHaveText("Saved");
    await page.waitForTimeout(3000);
    await show(page, "visible");
    await expect(layer(page, id)).toHaveText(WORDS);
    // A click elsewhere has nothing left to do.
    await page.getByTestId("viewport").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => textOf(page, id)).toBe(before);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() => textOf(page, id)).toBe(WORDS);
    await expect(status(page)).toHaveText("Saved");
    await page.reload();
    await expect(layer(page, id)).toHaveText(WORDS);
  });

  test(`the editor in the ${place} stays as it is when the page is hidden, and the words typed after that are kept too`, async ({ page }) => {
    await open(page);
    const { id } = await find(page, "Release notes, drafted");
    const before = await textOf(page, id);
    const target = await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("First");
    await page.keyboard.press("ArrowLeft");
    await show(page, "hidden");
    await expect(status(page)).toHaveText("Saved");
    await show(page, "visible");
    await expect(target).toBeFocused();
    // A key that would delete the layer or choose a tool if the editor was closed.
    await page.keyboard.press("Backspace");
    await page.keyboard.type("v");
    expect(await status(page).textContent()).toBe("Unsaved changes");
    await reload(page);
    await expect(layer(page, id)).toHaveText("Firvt");
    await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Second");
    await show(page, "hidden");
    await show(page, "visible");
    await page.keyboard.type(" and third");
    await page.keyboard.press("Escape");
    expect(await textOf(page, id), "Escape gives back what was there when the editor was opened").toBe("Firvt");
    expect(await textOf(page, id)).not.toBe(before);
  });

  test(`a reload that does not happen leaves the editor in the ${place} open`, async ({ page }) => {
    await open(page);
    const { id } = await find(page, "Release notes, drafted");
    const target = await start(page, id);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("First");
    // Another part of the page asks first, and the person stays.
    await page.evaluate(() => addEventListener("beforeunload", (event) => event.preventDefault(), { once: true }));
    const asked = page.waitForEvent("dialog");
    const reloading = page.reload({ timeout: 3000 }).catch(() => null);
    await (await asked).dismiss();
    await reloading;
    expect(await textOf(page, id)).toBe("First");
    await expect(target).toBeFocused();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await page.getByTestId("viewport").click({ position: { x: 5, y: 5 } });
    expect((await textOf(page, id)).trim()).toBe("Firs");
  });

  test(`words in the ${place} that are typed back or given up leave nothing to save`, async ({ page }) => {
    await open(page);
    const { id } = await find(page, "Release notes, drafted");
    const before = await textOf(page, id);
    await start(page, id);
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    expect(await status(page).textContent()).toBe("Unsaved changes");
    await page.keyboard.press("Backspace");
    expect(await status(page).textContent()).toBe("Saved");
    await page.keyboard.type("?");
    await page.keyboard.press("Escape");
    expect(await status(page).textContent()).toBe("Saved");
    await show(page, "hidden");
    expect(await textOf(page, id)).toBe(before);
  });
}

test("opening a text with two spaces in a row does not count as typed", async ({ page }) => {
  await open(page);
  const { id } = await find(page, "Release notes, drafted");
  await tool(page, "patch_layers", { ops: [{ op: "update_text", nodeId: id, text: "Two  spaces" }] });
  await expect(status(page)).toHaveText("Saved");
  await PLACES.canvas!(page, id);
  await page.waitForTimeout(300);
  expect(await status(page).textContent()).toBe("Saved");
  await page.keyboard.press("Escape");
  expect(await textOf(page, id)).toBe("Two  spaces");
});

test("a text over the limit is not cut because the page is hidden for a moment", async ({ page }) => {
  await open(page);
  const { id } = await find(page, "Release notes, drafted");
  const field = await PLACES.inspector!(page, id);
  await field.fill(LONG);
  await show(page, "hidden");
  await show(page, "visible");
  expect((await field.inputValue()).slice(-4)).toBe("TAIL");
  await expect(status(page)).toHaveText("Unsaved changes");
});

test("nothing is called saved while words fit neither into the document nor into a copy", async ({ page, context }) => {
  await open(page);
  const { id } = await find(page, "Release notes, drafted");
  const field = await PLACES.inspector!(page, id);
  await field.fill(LONG);
  // An agent in this window hears that somebody is typing. Another person has finished other words.
  await expect(tool(page, "patch_layers", { ops: [{ op: "update_text", nodeId: id, text: "Agent" }] })).rejects.toThrow("A person is typing");
  const other = await context.newPage();
  await open(other);
  await writeByHand(other, id, "From another person");
  await expect.poll(() => textOf(page, id)).toBe("From another person");
  await field.press("Tab");
  await expect(page.getByTestId("draft-conflict")).toContainText("Text not saved");
  await page.waitForTimeout(2000);
  expect(await status(page).textContent()).toBe("Text not saved.");
});

for (const what of ["layer", "group"]) {
  test(`Hangul in composition on the canvas goes on when another window makes the ${what} invisible, and the words are stored`, async ({ page, context }) => {
    await open(page);
    const other = await context.newPage();
    await open(other);
    const { id } = await find(page, "Release notes, drafted");
    const target = await PLACES.canvas!(page, id);
    const nodeId = what === "layer" ? id : (await target.evaluate((element) => element.parentElement!.getAttribute("data-layer-id")))!;
    await page.keyboard.press("ControlOrMeta+a");
    const input = await context.newCDPSession(page);
    await input.send("Input.imeSetComposition", { text: "한글", selectionStart: 2, selectionEnd: 2 });
    await tool(other, "patch_layers", { ops: [{ op: "update_style", nodeId, styles: { visibility: "hidden" } }] });
    await page.waitForTimeout(1500);
    await expect(target, "the editor stays open").toBeFocused();
    await expect(target).toHaveText("한글");
    await expect(status(page)).toHaveText("Unsaved changes");
    await input.send("Input.insertText", { text: "한글" });
    await page.keyboard.press("Enter");
    await expect(status(page)).toHaveText("Saved");
    await expect.poll(() => textOf(other, id)).toBe("한글");
    await expect(target, "the other window's change comes after that").toHaveCSS("visibility", "hidden");
    await expect(page.getByTestId("conflict")).toHaveCount(0);
  });
}
