import { box, expect, find, frame, layer, open, saved, stylesOf, test, tool } from "./support.ts";

test("draws the demo in shadow roots and keeps an edit across a reload", async ({ page }) => {
  await open(page);
  for (const name of ["SaaS hero", "Pricing card", "Mobile review"]) await expect(page.locator(".artboard-label", { hasText: name })).toBeVisible();
  expect(await page.locator("[data-frame-id]").evaluateAll((hosts) => hosts.map((host) => host.shadowRoot?.childElementCount))).toEqual([1, 1, 1]);
  const headline = await find(page, "Release notes, drafted");
  await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: headline.id, styles: { color: "#aa0000" } }] });
  // The answer comes after the save, so there is nothing to wait for.
  await page.reload();
  await expect(layer(page, headline.id)).toHaveCSS("color", "rgb(170, 0, 0)");
  await expect(page.getByTestId("save-status")).toHaveAttribute("data-storage", "indexeddb");
});

test("shows an edit from another tab without a reload and points it out", async ({ page, context }) => {
  await open(page);
  const other = await context.newPage();
  await open(other);
  const button = await find(page, "Choose Team", "button");
  await tool(other, "patch_layers", { ops: [{ op: "update_text", nodeId: button.id, text: "Pick this plan" }] });
  await expect(layer(page, button.id)).toHaveText("Pick this plan");
  await expect(page.getByTestId("pulse")).toHaveAttribute("data-pulse-for", button.id);
  await expect(page.getByTestId("pulse")).toHaveCount(0, { timeout: 4000 });
});

test("keeps both versions when two people type into the same layer at once", async ({ page, context }) => {
  await open(page);
  const other = await context.newPage();
  await open(other);
  const button = await find(page, "Choose Team", "button");
  for (const [tab, text] of [[page, "From one"], [other, "From two"]] as const) {
    await layer(tab, button.id).dblclick();
    await layer(tab, button.id).fill(text);
  }
  await Promise.all([page, other].map((tab) => layer(tab, button.id).press("Enter")));
  const loser = await Promise.race([page, other].map(async (tab) => {
    await tab.getByTestId("conflict").waitFor();
    return tab;
  }));
  await loser.getByRole("button", { name: "Put mine next to it" }).click();
  await expect(loser.locator(".artboard-label", { hasText: "Pricing card (your version)" })).toBeVisible();
  await saved(loser);
  // The first tab hears of it a moment later if the other one has restored the copy.
  await expect.poll(async () => (await tool(page, "list_frames")).frames.length).toBe(4);
  const texts = await tool(page, "find_layers", { query: "From", tag: "button" });
  expect(texts.layers.map((item: { text: string }) => item.text).sort()).toEqual(["From one", "From two"]);
});

test("switches between light, dark and system, and remembers the choice", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await open(page);
  const canvas = page.locator(".stage");
  const light = await canvas.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.getByTestId("canvas-menu").click();
  await page.getByTestId("theme-dark").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const dark = await canvas.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(dark).not.toBe(light);
  await expect(layer(page, "demo-hero")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(canvas).toHaveCSS("background-color", dark);
});

test("zooms toward the pointer from 5% to 800%, pans and fits", async ({ page }) => {
  await open(page);
  const zoom = page.getByTestId("zoom");
  const headline = layer(page, (await find(page, "Release notes, drafted")).id);
  const start = await box(headline);
  const at = { x: start.x + 60, y: start.y + 20 };
  await page.mouse.move(at.x, at.y);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -60);
  await expect.poll(async () => (await box(headline)).width).toBeGreaterThan(start.width * 1.1);
  const near = await box(headline);
  const scale = near.width / start.width;
  expect(near.x + 60 * scale).toBeCloseTo(at.x, 0);
  expect(near.y + 20 * scale).toBeCloseTo(at.y, 0);
  for (let i = 0; i < 40; i += 1) await page.mouse.wheel(0, -400);
  await expect(zoom).toHaveText("800%");
  for (let i = 0; i < 60; i += 1) await page.mouse.wheel(0, 400);
  await expect(zoom).toHaveText("5%");
  await page.keyboard.up("Control");
  await page.keyboard.press("Shift+1");
  await expect.poll(async () => (await box(headline)).width).toBeCloseTo(start.width, 0);
  const before = await box(headline);
  await page.keyboard.down("Space");
  await page.mouse.move(600, 700);
  await page.mouse.down();
  await page.mouse.move(700, 640, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  await expect.poll(async () => (await box(headline)).x - before.x).toBeCloseTo(100, 0);
  await page.mouse.move(600, 600);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(500, 660, { steps: 4 });
  await page.mouse.up({ button: "middle" });
  await expect.poll(async () => (await box(headline)).x - before.x).toBeCloseTo(0, 0);
});

test("adds preset artboards and draws a free one", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Zoom options" }).press("Enter");
  await expect(page.getByRole("menuitem", { name: "Fit all artboards" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("menuitem", { name: "200%" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Zoom options" })).toBeFocused();
  await page.getByTestId("canvas-menu").press("Enter");
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("menuitemradio", { name: "Always scroll" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("canvas-menu")).toBeFocused();
  await page.getByRole("button", { name: "Tablet 834 × 1194" }).click();
  const { frames } = await tool(page, "list_frames");
  expect(frames.at(-1)).toMatchObject({ name: "Tablet", width: 834, height: 1194 });
  await expect(page.getByRole("heading", { name: "Tablet" })).toBeVisible();
  await page.keyboard.press("Shift+1");
  await expect(page.locator(".artboard-label", { hasText: "SaaS hero" })).toBeInViewport();
  await page.getByRole("button", { name: "Artboard", exact: true }).click();
  await page.mouse.move(420, 740);
  await page.mouse.down();
  await page.mouse.move(560, 800, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator(".artboard-label", { hasText: "Artboard" })).toBeVisible();
  const drawn = (await tool(page, "list_frames")).frames.at(-1);
  expect(await frame(page, drawn.id)).toMatchObject({ name: "Artboard" });
  expect(await stylesOf(page, drawn.id)).toEqual({ "background-color": "#ffffff" });
});

test("fits a narrow dock: panels open one at a time and everything stays reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await open(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByRole("button", { name: "Show layers" }).click();
  await expect(page.getByRole("tree")).toBeVisible();
  await page.getByRole("button", { name: "Show properties" }).click();
  await expect(page.getByRole("tree")).toBeHidden();
  await expect(page.getByRole("tab", { name: "Design" })).toBeVisible();
  await expect(page.getByRole("toolbar", { name: "Tools" })).toBeInViewport({ ratio: 1 });
});
