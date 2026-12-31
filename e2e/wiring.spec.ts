import { box, expect, find, layer, open, saved, test, tool } from "./support.ts";

for (const input of ["inline", "inspector"]) {
  for (const change of ["edit", "delete"]) {
    test(`${input} text survives a competing ${change}, reload and restore`, async ({ page }) => {
      await open(page);
      const { id } = await find(page, "Choose Team", "button");
      const target = layer(page, id);
      if (input === "inline") await target.dblclick();
      else await target.click({ modifiers: ["ControlOrMeta"] });
      const field = input === "inline" ? target : page.getByRole("textbox", { name: "Text content" });
      if (input === "inspector" && change === "edit") {
        await field.fill("Canceled draft");
        await field.press("Escape");
        await expect(target).toHaveText("Choose Team");
      }
      await field.fill("Local draft");
      const op = change === "edit" ? { op: "update_text", nodeId: id, text: "Remote text" } : { op: "delete", nodeId: id };
      await tool(page, "patch_layers", { ops: [op] });
      if (change === "edit") {
        if (input === "inline") await expect(field).toHaveText("Local draft");
        else await expect(field).toHaveValue("Local draft");
        await field.press("Tab");
        await expect(target).toHaveText("Remote text");
      } else await expect(target).toHaveCount(0);
      await expect(page.getByTestId("conflict")).toBeVisible();
      await saved(page);
      await page.reload();
      await page.getByRole("button", { name: "Put mine next to it" }).click();
      await expect(page.getByTestId("conflict")).toHaveCount(0);
      await saved(page);
      await page.reload();
      await expect(page.locator('button[data-layer-id]', { hasText: "Local draft" })).toHaveCount(1);
      if (change === "edit") await expect(target).toHaveText("Remote text");
      else await expect(target).toHaveCount(0);
      await expect(page.getByTestId("conflict")).toHaveCount(0);
    });
  }
}

test("imports the previewed Tailwind layers and resets a removed corner without a redraw", async ({ page }) => {
  await open(page);
  await page.keyboard.press("ControlOrMeta+Quote");
  await expect(page.getByTestId("viewport")).toHaveCSS("background-image", /radial-gradient/);
  await page.getByRole("button", { name: "Zoom options" }).click();
  await page.getByRole("menuitemcheckbox", { name: /Dot grid/ }).click();
  await expect(page.getByTestId("viewport")).toHaveCSS("background-image", "none");
  await page.getByRole("button", { name: "Show minimap" }).click();
  await expect(page.locator("[data-minimap-frame]")).toHaveCount(3);
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Search blocks, artboards and actions" }).fill("Import HTML");
  await page.getByRole("option", { name: /Import HTML/ }).click();
  await page.getByLabel("HTML code").fill('<p class="p-4 rounded-lg md:p-6 unknown" style="color: #165abc">Studio import</p>');
  await expect(page.locator(".import-removed")).toContainText("class unknown");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const { id } = await find(page, "Studio import", "p");
  const node = layer(page, id);
  await expect(node).toHaveCSS("padding-top", "24px");
  await expect(node).toHaveCSS("color", "rgb(22, 90, 188)");
  await expect(page.locator("[data-minimap-frame]")).toHaveCount(4);
  for (const radius of ["2px", null]) {
    await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: id, styles: { "border-top-left-radius": radius } }] });
    await expect(node).toHaveCSS("border-top-left-radius", radius ?? "8px");
  }
  await page.getByRole("tab", { name: "Code" }).click();
  await expect(page.getByTestId("code")).toContainText("Studio import");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 440, height: 820 });
  await page.getByRole("button", { name: "Show properties" }).click();
  await expect(page.getByTestId("code")).toBeVisible();
  await page.keyboard.press("Shift+2");
  const map = await page.getByTestId("canvas-minimap").boundingBox();
  const toggle = page.getByRole("button", { name: "Hide minimap" });
  await expect(toggle.locator("svg")).toBeInViewport({ ratio: 1 });
  const selection = await box(page.locator(".ov-outline").first());
  expect(selection.y).toBeGreaterThan(map!.y + map!.height);
  expect(selection.y + selection.height).toBeLessThan((await page.getByTestId("selection-bar").boundingBox())!.y);
});

test.describe("narrow touch dock", () => {
  test.use({ viewport: { width: 390, height: 820 }, hasTouch: true, deviceScaleFactor: 2 });
  test("keeps save feedback accessible and honors both motion preferences", async ({ page }) => {
    await open(page);
    await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toHaveCount(1);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--hairline-width").trim())).toMatch(/^0?\.5px$/);
    for (const source of ["os", "app"]) {
      await page.emulateMedia({ reducedMotion: source === "os" ? "reduce" : "no-preference" });
      await page.evaluate((useApp) => { document.documentElement.dataset.reducedMotion = String(useApp); }, source === "app");
      await page.keyboard.press("ControlOrMeta+0");
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      expect(await page.getByTestId("zoom").textContent()).toBe("100%");
      await page.keyboard.press("Shift+1");
      await page.keyboard.press("ControlOrMeta+k");
      await expect(page.getByRole("dialog")).toHaveCSS("animation-name", "none");
      await page.keyboard.press("Escape");
    }
  });
});
