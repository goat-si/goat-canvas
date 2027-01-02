import type { Page } from "@playwright/test";
import { box, expect, layer, open, saved, test } from "./support.ts";

const rail = (page: Page) => page.locator(".tool-rail");

async function useRail(page: Page) {
  await page.getByTestId("canvas-menu").click();
  await page.getByTestId("menu-tool-rail").click();
  await expect(rail(page)).toBeVisible();
}

test("the rail is off at first, takes the place of the top bar, and is remembered", async ({ page }) => {
  await open(page);
  await expect(page.locator(".top-bar")).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await useRail(page);
  await expect(page.getByTestId("canvas-menu")).toBeFocused();
  await expect(page.locator(".top-bar, .tools")).toHaveCount(0);
  expect(await box(rail(page))).toMatchObject({ x: 0, y: 0, width: 40, height: 900 });
  // Nothing stands over the canvas: it starts at the upper edge of the window.
  expect((await box(page.locator(".stage"))).y).toBe(0);
  await expect(page.locator(".panel.is-left > .panel-title").getByTestId("doc-name")).toHaveText("Quillport launch");
  await page.reload();
  await expect(layer(page, "demo-hero")).toBeVisible();
  await expect(rail(page)).toBeVisible();
  await page.getByTestId("canvas-menu").click();
  await expect(page.getByTestId("menu-tool-rail")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("menu-tool-rail").click();
  await expect(page.locator(".top-bar")).toBeVisible();
  await expect(page.getByTestId("canvas-menu")).toBeFocused();
});

test("every control of the top bar works from the rail", async ({ page }) => {
  await open(page);
  await useRail(page);
  for (const [name, tool] of [["Artboard", "frame"], ["Text", "text"], ["Select", "select"]] as const) {
    await rail(page).getByRole("button", { name, exact: true }).click();
    await expect(page.getByTestId("viewport")).toHaveAttribute("data-tool", tool);
  }
  await page.getByTestId("doc-name").click();
  await page.getByTestId("doc-name-input").fill("Autumn launch");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("doc-name")).toHaveText("Autumn launch");
  await saved(page);
  await rail(page).getByRole("button", { name: "Undo" }).click();
  await expect(page.getByTestId("doc-name")).toHaveText("Quillport launch");
  await rail(page).getByRole("button", { name: "Zoom options" }).click();
  await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
  await page.getByRole("menuitem", { name: "200%" }).click();
  await expect(page.getByTestId("zoom")).toHaveText("200%");
  await page.getByTestId("open-palette").click();
  await expect(page.getByRole("combobox", { name: /^Search/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await rail(page).getByRole("button", { name: "Present", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Present preview" })).toBeVisible();
});

test("with the left panel closed the rail shows the saving state, and its menu the document name", async ({ page }) => {
  await open(page);
  await useRail(page);
  await rail(page).getByRole("button", { name: "Hide layers" }).click();
  await expect(rail(page).getByTestId("save-status")).toHaveText("Saved");
  await page.getByTestId("canvas-menu").click();
  await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
  await page.getByTestId("menu-doc-name-input").fill("Winter launch");
  await page.keyboard.press("Enter");
  await rail(page).getByRole("button", { name: "Show layers" }).click();
  await expect(page.getByTestId("doc-name")).toHaveText("Winter launch");
});

test("a window that is too narrow or too low keeps the bar", async ({ page }) => {
  await open(page);
  await useRail(page);
  for (const size of [{ width: 1023, height: 900 }, { width: 539, height: 820 }, { width: 1280, height: 480 }]) {
    await page.setViewportSize(size);
    await expect(page.locator(".top-bar")).toBeVisible();
    await expect(rail(page)).toHaveCount(0);
    await page.getByTestId("canvas-menu").click();
    await expect(page.getByTestId("menu-present")).toBeVisible();
    await expect(page.getByTestId("menu-tool-rail")).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
  await expect(page.locator(".top-bar")).toHaveCSS("height", "40px");
  await page.setViewportSize({ width: 539, height: 820 });
  await expect(page.locator(".top-bar")).toHaveCSS("height", "36px");
  for (const size of [{ width: 1024, height: 520 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    await expect(rail(page)).toBeVisible();
    expect(await rail(page).evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true);
  }
});

test.describe("with a finger", () => {
  test.use({ viewport: { width: 1180, height: 760 }, hasTouch: true, isMobile: true });
  test("the buttons of the rail are 44px and all fit", async ({ page }) => {
    await open(page);
    await useRail(page);
    const sizes = await rail(page).getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect()).map(({ width, height, bottom }) => ({ width, height, bottom })));
    expect(sizes).toHaveLength(14);
    for (const { width, height, bottom } of sizes) {
      expect(width).toBeGreaterThanOrEqual(44);
      expect(height).toBeGreaterThanOrEqual(44);
      expect(bottom).toBeLessThanOrEqual(760);
    }
  });
});

test.describe("in a dock", () => {
  test.use({ viewport: { width: 539, height: 820 } });
  test("the page switcher of the sheet is one row that still does everything", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Show layers" }).click();
    const pages = page.locator(".pages");
    const choice = pages.getByRole("combobox", { name: "Page" });
    expect((await box(pages)).height).toBeLessThanOrEqual(40);
    await pages.getByRole("button", { name: "Add page" }).click();
    await expect(choice.locator("option")).toHaveText(["Page 1", "Page 2"]);
    await expect(choice.locator("option:checked")).toHaveText("Page 2");
    await pages.getByRole("button", { name: "Rename Page 2" }).click();
    await page.getByLabel("Page name").fill("Flows");
    await page.keyboard.press("Enter");
    await expect(choice.locator("option:checked")).toHaveText("Flows");
    await choice.selectOption({ label: "Page 1" });
    await expect(layer(page, "demo-hero")).toBeVisible();
    await choice.selectOption({ label: "Flows" });
    await pages.getByRole("button", { name: "Delete Flows" }).click();
    await expect(choice.locator("option")).toHaveText(["Page 1"]);
    expect((await box(pages)).height).toBeLessThanOrEqual(40);
  });
});
