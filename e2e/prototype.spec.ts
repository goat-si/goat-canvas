import { expect, find, layer, open, saved, test, tool } from "./support.ts";

test("presents the selected frame, follows a local layer link, and restores focus", async ({ page }) => {
  await open(page);
  const button = await find(page, "Connect a repository", "button");
  await tool(page, "patch_layers", { ops: [{ op: "set_link", nodeId: button.id, linkToArtboardId: "demo-pricing", transition: "fade" }] });
  await saved(page);
  await layer(page, button.id).click();
  const present = page.getByRole("button", { name: "Present" });
  await present.click();
  const dialog = page.getByRole("dialog", { name: "Present preview" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".present-title")).toContainText("SaaS hero");
  const hotspot = page.getByTestId(`preview-hotspot-${button.id}`);
  await expect(hotspot).toBeVisible();
  await hotspot.click();
  await expect(dialog.locator(".present-title")).toContainText("Pricing card");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(present).toBeFocused();
});

test("Present and shortcuts own their modal keys, while typing keeps editor shortcuts isolated", async ({ page }) => {
  await open(page);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("dialog", { name: "Present preview" })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".present-title")).toContainText("Pricing card");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Present preview" })).toHaveCount(0);

  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toContainText("Create component");
  await page.keyboard.press("Escape");

  const search = page.getByRole("searchbox", { name: "Search layers" });
  await search.fill("draft");
  await search.press("Shift+/");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveCount(0);
  await expect(search).toHaveValue(/draft/);
});

test("Cmd/Ctrl+Alt+K creates a component outside fields and does not leak through a field", async ({ page }) => {
  await open(page);
  await page.getByRole("treeitem", { name: "SaaS hero", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+Alt+K");
  await expect.poll(async () => (await tool(page, "read_layers", { id: "demo-hero" })).layer.component).toBe(true);

  await page.getByRole("treeitem", { name: "SaaS hero", exact: true }).press("F2");
  const name = page.getByLabel("Layer name");
  await name.fill("SaaS hero draft");
  await name.press("ControlOrMeta+Alt+K");
  await expect(page.getByRole("dialog", { name: "Present preview" })).toHaveCount(0);
  await expect(name).toHaveValue("SaaS hero draft");
});

test("keeps Present and the shortcut sheet usable at the narrow topbar width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await open(page);
  await page.getByTestId("canvas-menu").click();
  const present = page.getByTestId("menu-present");
  await expect(present).toBeVisible();
  await present.click();
  const preview = page.getByRole("dialog", { name: "Present preview" });
  await expect(preview).toBeVisible();
  expect((await preview.boundingBox())?.width).toBe(390);
  await page.keyboard.press("Escape");
  await page.keyboard.press("?");
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  expect((await shortcuts.boundingBox())?.width).toBeLessThanOrEqual(390);
});
