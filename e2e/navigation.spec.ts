import { expect, find, layer, open, saved, test, tool } from "./support.ts";

test("fits the entire artboard and hits the rendered button after scale, slide and resize", async ({ page }) => {
  await open(page);
  const next = await find(page, "Connect a repository", "button");
  const back = await find(page, "Choose Team", "button");
  await layer(page, next.id).click();
  await page.getByRole("combobox", { name: "Link to" }).selectOption("demo-pricing");
  await page.getByRole("combobox", { name: "Transition" }).selectOption("slide");
  await saved(page);
  await page.reload();
  await expect(page.getByTestId("viewport")).toBeVisible();
  await tool(page, "patch_layers", { ops: [{ op: "set_link", nodeId: back.id, linkToArtboardId: "demo-hero", transition: "instant" }] });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("canvas-menu").click();
  await page.getByTestId("menu-present").click();
  const dialog = page.getByRole("dialog", { name: "Present preview" });
  const artboard = dialog.locator(".artboard-host");
  await expect(artboard).toBeInViewport({ ratio: 0.999 });
  const follow = async (id: string) => {
    const box = await dialog.locator(`[data-layer-id="${id}"]`).boundingBox();
    if (!box) throw new Error("The linked button is missing");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  await expect(dialog.getByTestId(`preview-hotspot-${next.id}`)).toBeInViewport();
  await follow(next.id);
  await expect(dialog.locator(".present-title")).toContainText("Pricing card");
  await page.setViewportSize({ width: 1024, height: 668 });
  await expect(artboard).toBeInViewport({ ratio: 0.999 });
  await dialog.locator(".present-stage").evaluate(async (el) => {
    await Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished));
  });
  await follow(back.id);
  await expect(dialog.locator(".present-title")).toContainText("SaaS hero");
  await page.keyboard.press("ArrowLeft");
  await expect(dialog.locator(".present-title")).toContainText("Mobile review");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect((await tool(page, "read_layers", { id: next.id })).layer).toMatchObject({ transition: "slide", linkToArtboardId: "demo-pricing" });
});

test("hints only visible in-document targets, suppresses editing and ignores IME keys", async ({ page }) => {
  await open(page);
  const link = await find(page, "Pricing link", "a");
  const hidden = await find(page, "Sign in", "a");
  await tool(page, "patch_layers", { ops: [
    { op: "set_link", nodeId: link.id, linkToArtboardId: "demo-pricing" },
    { op: "set_link", nodeId: hidden.id, linkToArtboardId: "demo-mobile" },
    { op: "toggle", nodeId: hidden.id, hidden: true },
  ] });
  const hero = page.locator('[data-row="demo-hero"]');
  await hero.click();
  await hero.dispatchEvent("keydown", { key: "?", isComposing: true });
  await hero.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, keyCode: 229 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Control+Enter");
  const dialog = page.getByRole("dialog", { name: "Present preview" });
  await expect(dialog.getByTestId(`preview-hotspot-${link.id}`)).toBeVisible();
  await expect(dialog.locator("[data-link-hotspot]")).toHaveCount(1);
  await page.keyboard.press("Control+Alt+k");
  await page.keyboard.press("Delete");
  expect((await tool(page, "read_layers", { id: "demo-hero", depth: 0 })).layer).not.toHaveProperty("component");
  const stage = dialog.locator(".present-stage");
  await stage.click({ position: { x: 8, y: 8 } });
  await expect(stage).toHaveClass(/is-missed/);
  await expect(stage).not.toHaveClass(/is-missed/);
  await dialog.locator(".present-bar button").first().dispatchEvent("keydown", { key: "ArrowRight", isComposing: true });
  await expect(dialog.locator(".present-title")).toContainText("SaaS hero");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("?");
  const guide = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(guide.getByText("Create component", { exact: true })).toBeVisible();
  await expect(guide.locator("dl")).not.toContainText(/[가-힣]/);
  await guide.getByRole("button", { name: "Close shortcuts" }).click();
  await page.getByTestId("canvas-menu").click();
  await page.getByTestId("locale-ko").click();
  await page.keyboard.press("?");
  const korean = page.getByRole("dialog", { name: "키보드 단축키" });
  await expect(korean.getByText("컴포넌트 만들기", { exact: true })).toHaveCSS("font-weight", "600");
  await expect(korean.locator("dl")).not.toContainText("Create component");
});

test("follows the next hotspot immediately after an animated transition without a resize", async ({ page }) => {
  await open(page);
  const a = await find(page, "Connect a repository", "button");
  const b = await find(page, "Choose Team", "button");
  await tool(page, "patch_layers", { ops: [
    { op: "set_link", nodeId: a.id, linkToArtboardId: "demo-pricing", transition: "fade" },
    { op: "set_link", nodeId: b.id, linkToArtboardId: "demo-hero", transition: "slide" },
  ] });
  await page.getByRole("button", { name: "Present", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Present preview" });
  for (const id of [a.id, b.id, a.id]) {
    await dialog.getByTestId(`preview-hotspot-${id}`).click({ timeout: 3000 });
  }
  await expect(dialog.locator(".present-title")).toContainText("Pricing card");
});
