import { expect, find, layer, open, test, tool } from "./support.ts";

test("shows where an agent is at work, follows the artboard, and keeps it out of locked layers", async ({ page }) => {
  await open(page);
  const halo = (id: string) => page.locator(`[data-testid="working"][data-working-for="${id}"]`);
  await tool(page, "mark_working", { nodeIds: ["demo-hero"], label: "Drawing the error state" });
  await expect(halo("demo-hero")).toHaveText("Drawing the error state");
  const near = async () => {
    const [a, b] = [await halo("demo-hero").boundingBox(), await layer(page, "demo-hero").boundingBox()];
    return Math.abs(a!.x - b!.x) + Math.abs(a!.width - b!.width);
  };
  await expect.poll(near).toBeLessThan(2);
  await page.mouse.move(700, 450);
  await page.mouse.wheel(120, 60);
  await expect.poll(near).toBeLessThan(2);

  const button = await find(page, "Choose Team", "button");
  await tool(page, "patch_layers", { ops: [{ op: "update_text", nodeId: button.id, text: "Choose this" }] });
  await expect(halo("demo-pricing")).toHaveText("Agent working");
  await tool(page, "clear_working", {});
  await expect(page.getByTestId("working")).toHaveCount(0);

  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: button.id, locked: true }] });
  const refused = await page.evaluate((id) => window.__GOAT_APP_MCP__!.call("patch_layers", { ops: [{ op: "delete", nodeId: id }] }).then(() => "applied", (error) => (error as { code: string }).code), button.id);
  expect(refused).toBe("layer_locked");
  await expect(layer(page, button.id)).toHaveText("Choose this");
});

test("tells what an agent changed in one place: the layers panel, or the canvas without it", async ({ page }) => {
  await open(page);
  const [canvas, panel] = [page.getByTestId("agent-toast"), page.locator(".sync-change")];
  const edit = (text: string) => tool(page, "patch_layers", { ops: [{ op: "update_text", nodeId: button.id, text }] });
  const button = await find(page, "Choose Team", "button");
  await edit("One");
  await expect(panel).toContainText("An agent changed 1 layer");
  await expect(canvas).toHaveCount(0);
  await panel.getByRole("button", { name: "Show", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator(`[data-row="${button.id}"]`)).toHaveAttribute("aria-selected", "true");

  await page.getByRole("button", { name: "Hide layers" }).click();
  await edit("Two");
  await expect(canvas).toContainText("An agent changed 1 layer");
  await expect(panel).toHaveCount(0);
  await canvas.getByRole("button", { name: "Dismiss change notice" }).click();
  await expect(canvas).toHaveCount(0);

  // In a narrow window the panel is a sheet. Pulled down to its edge it tells nothing.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Show layers" }).click();
  await edit("Three");
  await expect(panel).toBeVisible();
  await expect(canvas).toHaveCount(0);
  await page.getByTestId("viewport").click({ position: { x: 20, y: 120 } });
  await expect(page.locator(".workspace")).toHaveAttribute("data-sheet-stage", "peek");
  await edit("Four");
  await expect(canvas).toBeVisible();
  await expect(panel).toBeHidden();
});

for (const colorScheme of ["light", "dark"] as const) test(`shows a change in ink, with a line that stands out on any ground, and holds still if motion is reduced (${colorScheme})`, async ({ page }) => {
  await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
  await open(page);
  const button = await find(page, "Choose Team", "button");
  await tool(page, "patch_layers", { ops: [{ op: "update_text", nodeId: button.id, text: "Choose this" }] });
  const seen = await page.getByTestId("pulse").evaluate((element) => {
    const { animationName, opacity, boxShadow } = getComputedStyle(element);
    return { animationName, opacity, lines: boxShadow.match(/rgb\(\d+, \d+, \d+\)/g)!.map((color) => color.match(/\d+/g)!.map(Number)) };
  });
  expect(seen).toMatchObject({ animationName: "none", opacity: "1" });
  // No hue, and one line near black and one near white.
  for (const line of seen.lines) expect(Math.max(...line) - Math.min(...line)).toBeLessThan(12);
  const shades = seen.lines.slice(0, 2).map(([red]) => red!).sort((a, b) => a - b);
  expect(shades[0]).toBeLessThan(40);
  expect(shades[1]).toBeGreaterThan(230);
  await expect(page.getByTestId("pulse")).toHaveCount(0, { timeout: 4000 });
});
