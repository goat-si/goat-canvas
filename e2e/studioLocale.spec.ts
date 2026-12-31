import { expect, open, test, tool } from "./support.ts";

test("studio language persists while the gallery can keep its own explicit language", async ({ page }) => {
  await open(page);
  await page.getByTestId("locale-switch").click();
  await expect(page.getByTestId("locale-switch")).toHaveAttribute("aria-label", "영어로 변경");
  await expect(page.getByRole("banner").getByRole("button", { name: "레이어 숨기기" })).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("viewport")).toBeVisible();
  await expect(page.getByTestId("locale-switch")).toHaveAttribute("aria-label", "영어로 변경");

  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: /검색/ }).fill("템플릿");
  await page.keyboard.press("Enter");
  await expect(page.locator('.template-grid[lang="ko"]')).toBeVisible();
  await page.getByRole("button", { name: "English" }).click();
  await expect(page.locator('.template-grid[lang="en"]')).toBeVisible();
  await page.getByRole("button", { name: "닫기" }).click();
  await page.getByTestId("locale-switch").click();
  await expect(page.getByTestId("locale-switch")).toHaveAttribute("aria-label", "Change language to Korean");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: /Search/ }).fill("template");
  await page.keyboard.press("Enter");
  await expect(page.locator('.template-grid[lang="en"]')).toBeVisible();
  await expect(page.locator('.template-grid[lang="ko"]')).toHaveCount(0);
});

test("invalid locale and denied preference storage fall back and remain interactive", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("goat-canvas:studio-locale", "invalid");
    localStorage.setItem("goat-canvas:template-locale", "invalid");
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    Object.defineProperty(Storage.prototype, "getItem", { configurable: true, value(this: Storage, key: string) {
      if (key.includes("locale")) throw new DOMException("blocked", "SecurityError");
      return getItem.call(this, key);
    } });
    Object.defineProperty(Storage.prototype, "setItem", { configurable: true, value(this: Storage, key: string, value: string) {
      if (key.includes("locale")) throw new DOMException("blocked", "SecurityError");
      return setItem.call(this, key, value);
    } });
  });
  await open(page);
  await expect(page.getByTestId("locale-switch")).toHaveAttribute("aria-label", "Change language to Korean");
  await page.getByTestId("locale-switch").click();
  await expect(page.getByTestId("locale-switch")).toHaveAttribute("aria-label", "영어로 변경");
  await page.reload();
  await expect(page.getByTestId("viewport")).toBeVisible();
  await expect(page.getByTestId("locale-switch")).toHaveAttribute("aria-label", "Change language to Korean");
  await tool(page, "read_selection");
});
