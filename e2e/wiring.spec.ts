import { expect, find, layer, open, saved, test, tool } from "./support.ts";

for (const input of ["inline", "inspector"]) {
  for (const change of ["edit", "delete"]) {
    test(`${input} text survives a competing ${change}, reload and restore`, async ({ page }) => {
      await open(page);
      const { id } = await find(page, "Choose Team", "button");
      const target = layer(page, id);
      if (input === "inline") await target.dblclick();
      else await target.click({ modifiers: ["ControlOrMeta"] });
      const field = input === "inline" ? target : page.getByRole("textbox", { name: "Text content" });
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
  await page.getByRole("combobox").fill("Import HTML");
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
});
