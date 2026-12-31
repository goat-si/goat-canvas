import { TEMPLATES } from "../src/core/templates.ts";
import { expect, frame, layer, open, test, tool } from "./support.ts";

test("gallery renders all twelve localized designs, inserts editable artboards and supports undo", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  const initial = (await tool(page, "list_frames")).frames.length;
  await page.getByRole("button", { name: "Starter templates" }).click();
  for (const locale of ["en", "ko"] as const) {
    await page.getByRole("button", { name: locale === "en" ? "English" : "한국어" }).click();
    const previews = page.locator(`.template-grid[lang="${locale}"] .artboard-host`);
    await expect(previews).toHaveCount(6);
    const layout = await previews.evaluateAll((hosts) => hosts.map((host) => {
      const root = host.shadowRoot!.querySelector(".artboard")!;
      const bounds = root.getBoundingClientRect();
      const clipped = [...root.querySelectorAll<HTMLElement>("*")].filter((element) => {
        if (!element.childElementCount && element.textContent?.trim()) {
          const rect = element.getBoundingClientRect();
          return rect.left < bounds.left - 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1 || rect.right > bounds.right + 1;
        }
        return false;
      });
      return { width: bounds.width, title: root.querySelector("h1")!.textContent, clipped: clipped.map((el) => el.textContent) };
    }));
    layout.forEach(({ width, title, clipped }, i) => {
      expect(width).toBeGreaterThan(64);
      expect(title).toMatch(locale === "ko" ? /[가-힣]/ : /[A-Za-z]/);
      expect(clipped, `${TEMPLATES[i]!.id} ${locale}`).toEqual([]);
    });
  }
  for (let i = 0; i < 2; i++) {
    if (i) {
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("combobox", { name: /Search blocks/ }).fill("템플릿");
      await page.keyboard.press("Enter");
    }
    await page.locator('[data-template="og-social"]').click();
    const { selection } = await tool(page, "read_selection");
    expect(selection).toHaveLength(1);
    const id = selection[0].id;
    expect(await frame(page, id)).toMatchObject({ width: 1200, height: 630, name: "OG 소셜 공유 카드" });
    await expect(layer(page, id).locator("h1")).toContainText("디자인 리뷰");
    expect((await tool(page, "list_frames")).frames).toHaveLength(initial + i + 1);
  }
  await page.keyboard.press("ControlOrMeta+z");
  expect((await tool(page, "list_frames")).frames).toHaveLength(initial + 1);
});

for (const width of [420, 390]) {
  test.describe(`${width}px workspace`, () => {
    test.use({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: width === 390, hasTouch: width === 390 });
    test("reaches both sheets, gallery and color selector without clipping", async ({ page }) => {
      await open(page);
      const press = async (name: string) => {
        const button = page.getByRole("button", { name, exact: true });
        await expect(button).toBeInViewport({ ratio: 1 });
        if (width === 390) {
          const box = await button.boundingBox();
          expect(Math.min(box!.height, box!.width), name).toBeGreaterThanOrEqual(44);
          await button.tap();
        } else await button.click();
      };
      await press("Show layers");
      await expect(page.getByPlaceholder("Search layers")).toBeInViewport({ ratio: 1 });
      await press("Show properties");
      await press("Starter templates");
      await press("한국어");
      await expect(page.locator(".template-grid > button")).toHaveCount(6);
      await expect(page.locator(".template-grid > button").last()).toBeInViewport({ ratio: 1 });
      await press("Close");
      await press("Hide properties");
      await press("Insert or run a command");
      await expect(page.getByLabel("Color palette")).toBeInViewport({ ratio: 1 });
      await page.getByLabel("Color palette").selectOption("iris");
      await expect(page.locator("html")).toHaveAttribute("data-goat-palette", "iris");
      await expect(page.locator(".top-bar")).toHaveCSS("box-shadow", /-0\.5px/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    });
  });
}
