import { box, expect, find, open, saved, test, tool } from "./support.ts";

test("Present keeps hotspots aligned in Fit and scrollable 100%, with persistent IME-safe hints", async ({ page }) => {
  await open(page);
  const link = await find(page, "Connect a repository", "button");
  await tool(page, "patch_layers", { ops: [{ op: "set_link", nodeId: link.id, linkToArtboardId: "demo-pricing", transition: "slide" }] });
  await page.setViewportSize({ width: 390, height: 620 });
  await page.getByRole("button", { name: "Present", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Present preview" });
  const stage = dialog.locator(".present-stage");
  const board = dialog.locator(".artboard-host");
  const hotspot = dialog.getByTestId("preview-hotspot-" + link.id);
  const hints = dialog.getByRole("button", { name: "Hotspot hints" });
  await expect(board).toBeInViewport({ ratio: 0.999 });
  await expect(hints).toHaveAttribute("aria-pressed", "false");
  await hints.dispatchEvent("keydown", { key: "h", isComposing: true });
  await hints.dispatchEvent("keydown", { key: "h", keyCode: 229 });
  await expect(hints).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("h");
  await expect(hints).toHaveAttribute("aria-pressed", "true");
  await expect(hotspot).not.toHaveCSS("box-shadow", "none");
  await dialog.getByRole("button", { name: "100%" }).click();
  expect((await box(board)).width).toBeCloseTo(1280);
  expect((await box(board)).x).toBeGreaterThanOrEqual(0);
  await stage.evaluate((el) => el.scrollTo(el.scrollWidth, el.scrollHeight));
  const end = await box(board);
  expect(end.x + end.width).toBeLessThanOrEqual(390);
  expect(end.y + end.height).toBeLessThanOrEqual(620);
  await hotspot.scrollIntoViewIfNeeded();
  const art = await box(dialog.locator('[data-layer-id="' + link.id + '"]'));
  const target = await box(hotspot);
  expect(target.cx).toBeCloseTo(art.cx, 0);
  expect(target.cy).toBeCloseTo(art.cy, 0);
  await page.setViewportSize({ width: 420, height: 820 });
  await dialog.getByRole("button", { name: "Fit", exact: true }).click();
  await expect(board).toBeInViewport({ ratio: 0.999 });
  expect(await dialog.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(420);
  await hotspot.click();
  await expect(stage).toHaveAttribute("data-transition", "slide");
  await expect(hints).toHaveAttribute("aria-pressed", "true");
  await hints.click();
  await expect(hints).toHaveAttribute("aria-pressed", "false");
});

test("live links can cross pages and arrows then follow the destination page", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Add page" }).click();
  const second = (await tool(page, "list_frames")).pages.find((p: { open: boolean }) => p.open);
  await tool(page, "patch_layers", { ops: [
    { op: "insert", parentId: second.id, node: { id: "other", name: "Other page", tag: "section" } },
    { op: "insert", parentId: second.id, node: { id: "further", name: "Further", tag: "section" } },
    { op: "set_link", nodeId: "demo-hero", linkToArtboardId: "other", transition: "fade" },
  ] });
  await saved(page);
  await page.getByRole("button", { name: /^Page 1/ }).click();
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await page.getByTestId("preview-hotspot-demo-hero").click();
  await expect(page.locator(".present-title")).toContainText("Other page");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".present-title")).toContainText("Further");
});
