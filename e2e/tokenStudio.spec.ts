import { readFile } from "node:fs/promises";
import { expect, layer, open, saved, stylesOf, test, tool } from "./support.ts";

test("manages tokens and previews Tailwind @theme without a selection", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("heading", { name: "Tokens" })).toBeVisible();
  await page.getByLabel("New token kind").selectOption("Color");
  await page.getByLabel("New token name").fill("brand");
  await page.getByLabel("New token value").fill("#0b6b45");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator(".token-row .token-kind", { hasText: "Color" })).toBeVisible();
  await page.getByRole("tab", { name: "Code" }).click();
  await page.getByRole("button", { name: "Tailwind @theme" }).click();
  await expect(page.getByTestId("code")).toContainText("@theme");
  await expect(page.getByTestId("code")).toContainText("--color-brand");
  await expect(page.getByRole("button", { name: /\.png/ })).toHaveCount(0);
});

test("previews edits across boards, cancels and renames bound fills in one persisted undo step", async ({ page }) => {
  await open(page);
  const add = async (kind: string, name: string, value: string) => {
    if (!await page.getByLabel("New token name").isVisible()) await page.getByRole("button", { name: "New token", exact: true }).click();
    await page.getByLabel("New token kind").selectOption(kind);
    await page.getByLabel("New token name").fill(name);
    await page.getByLabel("New token value").fill(value);
    await page.getByRole("button", { name: "Add", exact: true }).click();
  };
  await add("Color", "brand", "#e3f5ed");
  await add("Radius", "card", "16px");
  await add("Spacing", "gutter", "24");
  await add("Font", "body", "system-ui");
  const boards = ["demo-hero", "demo-mobile"];
  for (const id of boards) {
    await page.locator(`[data-row="${id}"]`).click();
    await page.locator(".token-bindings").getByRole("button", { name: "Fill", exact: true }).click();
    await expect(layer(page, id)).toHaveCSS("background-color", "rgb(227, 245, 237)");
  }
  const value = page.getByLabel("brand value", { exact: true });
  await value.fill("#ccffee");
  for (const id of boards) await expect(layer(page, id)).toHaveCSS("background-color", "rgb(204, 255, 238)");
  await value.press("Escape");
  for (const id of boards) await expect(layer(page, id)).toHaveCSS("background-color", "rgb(227, 245, 237)");
  const editName = page.getByLabel("brand name", { exact: true });
  await editName.fill("forest");
  await editName.press("Enter");
  const check = async (key: string) => {
    for (const id of boards) expect((await stylesOf(page, id))["background-color"]).toBe(key);
  };
  await check("$color-forest");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await check("$color-brand");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await check("$color-forest");
  const bindings = page.locator(".token-bindings");
  for (const label of ["Radius", "Gap", "Padding", "Font", "Text", "Border"]) {
    await bindings.getByRole("button", { name: label, exact: true }).click();
  }
  await saved(page);
  await page.reload();
  await expect(layer(page, "demo-mobile")).toHaveCSS("padding-left", "24px");
  await check("$color-forest");
  expect(await stylesOf(page, "demo-mobile")).toMatchObject({
    "border-radius": "$radius-card", "font-family": "$font-body", gap: "$spacing-gutter",
    "padding-right": "$spacing-gutter", color: "$color-forest", "border-color": "$color-forest",
  });
});

test("theme preview, clipboard and file agree on pages with two or zero artboards", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  await page.getByLabel("New token name").fill("ink");
  await page.getByLabel("New token value").fill("#15181c");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await tool(page, "patch_layers", { ops: [{ op: "delete", nodeId: "demo-pricing" }] });
  const expected = "@theme {\n  --color-ink: #15181c;\n}";
  for (const count of [2, 0]) {
    if (!count) await page.getByRole("button", { name: "Add page" }).click();
    expect((await tool(page, "list_frames")).frames).toHaveLength(count);
    expect((await tool(page, "read_selection")).selection).toHaveLength(0);
    await page.locator("#tab-code").click();
    await page.getByRole("button", { name: "Tailwind @theme" }).click();
    const preview = page.getByTestId("code");
    await expect(preview).toHaveText(expected);
    await page.getByRole("button", { name: "Copy CSS" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Save theme.css" }).click()]);
    expect(file.suggestedFilename()).toBe("theme.css");
    expect(await readFile(await file.path(), "utf8")).toBe(expected);
    await page.getByRole("button", { name: "HTML", exact: true }).click();
    await expect(preview).toHaveCount(0);
    await page.getByRole("button", { name: "React + Tailwind", exact: true }).click();
    await expect(page.locator("#right-body .preset-list button")).toHaveCount(count);
  }
});

test("invalid token edits leave the original preview intact and unused tokens can be deleted and restored", async ({ page }) => {
  await open(page);
  await page.getByLabel("New token name").fill("ink");
  const value = page.getByLabel("New token value");
  await value.fill("12px");
  const add = page.getByRole("button", { name: "Add", exact: true });
  await add.click();
  await expect(page.locator(".token-row")).toHaveCount(0);
  await expect(page.getByTestId("toast")).toContainText("valid value");
  await value.fill("#15181c");
  await add.click();
  const input = page.getByLabel("ink value", { exact: true });
  await input.fill("$color-ink");
  await input.press("Enter");
  await expect(input).toHaveValue("#15181c");
  await page.getByRole("button", { name: "Delete ink", exact: true }).click();
  await expect(input).toHaveCount(0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(input).toHaveValue("#15181c");
});
