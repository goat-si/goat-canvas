import { expect, open, test } from "./support.ts";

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
