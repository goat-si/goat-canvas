import { expect, open, test } from "./support.ts";

for (const width of [1440, 540, 440, 420, 390]) {
  test.describe(`Command search at ${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 });
    test("shows the entire search prompt and keeps its accessible name", async ({ page }) => {
      await open(page);
      const trigger = page.getByRole("button", { name: "Insert or run a command" });
      await expect(trigger).toBeInViewport({ ratio: 1 });
      const label = trigger.locator("span:visible");
      await expect(label).toBeVisible();
      expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await trigger.click();
      const search = page.getByRole("combobox", { name: "Search blocks, artboards and actions", exact: true });
      await expect(search).toBeFocused();
      await expect(search).toBeInViewport({ ratio: 1 });
      const { text, available } = await search.evaluate(async (input: HTMLInputElement) => {
        await document.fonts.ready;
        // Input scrollWidth can omit clipped placeholder text. Measure it in the actual placeholder font.
        const context = document.createElement("canvas").getContext("2d")!;
        const prompt = getComputedStyle(input, "::placeholder");
        context.font = prompt.font;
        context.letterSpacing = prompt.letterSpacing;
        const style = getComputedStyle(input);
        return {
          text: context.measureText(input.placeholder).width,
          available: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        };
      });
      expect(text).toBeGreaterThan(0);
      expect(text).toBeLessThanOrEqual(available);
      await search.fill("Button");
      await expect(page.getByRole("option", { name: /^Button\b/ })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(search).toBeHidden();
    });
  });
}
