import type { Page } from "@playwright/test";
import { expect, find, layer, open, saved, test, tool } from "./support.ts";

/**
 * Elements of the right panel, and the panel itself, that draw a line around or along themselves. A hairline made with a
 * shadow counts like a border, so that a line cannot hide from the count.
 */
const lines = (page: Page) => page.evaluate(() => {
  const isSeen = (color: string) => color !== "transparent" && !/[,/] ?0\)$/.test(color);
  return [...document.querySelectorAll(".panel.is-right, .panel.is-right *")].filter((element) => {
    if (!element.checkVisibility({ opacityProperty: true }) || element.getBoundingClientRect().width < 2) return false;
    const style = getComputedStyle(element);
    const border = (["top", "right", "bottom", "left"] as const).some((side) =>
      parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 && style.getPropertyValue(`border-${side}-style`) !== "none" && isSeen(style.getPropertyValue(`border-${side}-color`)));
    return border || / 0px 0px 0px (?:0\.5|1)px/.test(style.boxShadow);
  }).map((element) => `${element.tagName.toLowerCase()}.${element.className}`);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the inspector groups by distance instead of lines, ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await open(page);
    expect((await lines(page)).length, "nothing selected").toBeLessThanOrEqual(5);
    const text = await find(page, "Release notes, drafted");
    for (const id of ["demo-hero", "demo-mobile", text.id]) {
      if (id === text.id) await layer(page, id).click();
      else await page.locator(`[data-row="${id}"]`).click();
      await expect(page.locator(".inspector-head h2")).toHaveText((await tool(page, "read_layers", { id, depth: 0 })).layer.name);
      const found = await lines(page);
      expect(found.length, `${id}: ${found.join(", ")}`).toBeLessThanOrEqual(12);
      // What is left is the edge of the panel and the edges of color samples.
      expect(found.filter((name) => !name.includes("swatch"))).toEqual(["aside.panel is-right"]);
    }
  });
}

test("stronger contrast gives the fields their lines back", async ({ page }) => {
  await page.emulateMedia({ contrast: "more" });
  await open(page);
  await page.locator('[data-row="demo-hero"]').click();
  const field = page.getByRole("textbox", { name: "Width", exact: true });
  expect(await field.evaluate((element) => getComputedStyle(element).borderColor)).not.toMatch(/, 0\)|transparent/);
});

test("sections close with the keyboard, stay closed for other layers and after a reload", async ({ page }) => {
  await open(page);
  await page.locator('[data-row="demo-hero"]').click();
  const toggle = page.getByRole("heading", { name: "Fill", exact: true }).getByRole("button");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(page.getByLabel("Fill value", { exact: true })).toHaveCount(0);
  await page.locator('[data-row="demo-pricing"]').click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(layer(page, "demo-hero")).toBeVisible();
  await page.locator('[data-row="demo-hero"]').click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(page.getByLabel("Fill value", { exact: true })).toBeVisible();
});

test("closing a section keeps what was typed in it, and a locked layer can still be read", async ({ page }) => {
  await open(page);
  await page.locator('[data-row="demo-hero"]').click();
  await page.getByLabel("Corner radius", { exact: true }).fill("14");
  const toggle = page.getByRole("heading", { name: "Stroke and corners" }).getByRole("button");
  await toggle.click();
  await expect(layer(page, "demo-hero")).toHaveCSS("border-radius", "14px");
  await saved(page);
  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: "demo-hero", locked: true }] });
  await expect(page.getByLabel("Fill value", { exact: true })).toBeDisabled();
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(page.getByLabel("Corner radius", { exact: true })).toBeDisabled();
});

test("without a selection new artboards come before tokens", async ({ page }) => {
  await open(page);
  await expect(page.locator("#right-body").getByRole("heading")).toHaveText(["New artboard", "Tokens"]);
  await expect(page.getByRole("button", { name: "Starter templates" })).toBeInViewport();
});
