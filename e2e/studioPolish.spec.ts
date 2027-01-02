import type { Page } from "@playwright/test";
import { box, expect, find, layer, open, saved, test, tool } from "./support.ts";

/** Measure the editor chrome separately from authored art, which can have any type scale. */
async function checkControls(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  const problems = await page.evaluate(() => {
    const issues: string[] = [];
    for (const area of [document.documentElement, document.body, ...document.querySelectorAll("#app, .workspace, .panel.is-right")]) {
      if (area.scrollTop) issues.push(area.tagName + "." + area.className + " scrolled " + area.scrollTop + " / " + area.scrollHeight);
    }
    const areas = document.querySelectorAll<HTMLElement>(".top-bar, .panel.is-right, .present-shell");
    for (const area of areas) {
      for (const item of area.querySelectorAll<HTMLElement>(
        "button, .field-label, .field-short, .box-name, .segment, .segments, .section, .panel-body, h2, .present-foot, .present-bar",
      )) {
        if (!item.checkVisibility() || item.clientWidth < 2) continue;
        const label = item.getAttribute("aria-label") || item.textContent?.trim().slice(0, 40) || item.className;
        const style = getComputedStyle(item);
        if (item.scrollWidth > item.clientWidth + 1) issues.push(label + " overflow " + (item.scrollWidth - item.clientWidth));
        if (parseFloat(style.fontSize) < 12) issues.push(label + " size " + style.fontSize);
        if (item.matches("button, .field-label, .field-short, .box-name, h2") && /[가-힣]/.test(label) && Number(style.fontWeight) < 600) {
          issues.push(label + " weight " + style.fontWeight);
        }
      }
    }
    if (document.documentElement.scrollWidth > innerWidth) issues.push("page overflow");
    return issues;
  });
  expect(problems).toEqual([]);
  await expect(page.locator(".top-bar")).toBeInViewport({ ratio: 1 });
}

for (const width of [1440, 420, 390]) {
  test.describe(`Inspector at ${width}px`, () => {
    const compact = width < 500;
    const colorScheme = width === 420 ? "light" : "dark";
    test.use({
      viewport: { width, height: compact ? 844 : 900 }, deviceScaleFactor: compact ? 2 : 1,
      hasTouch: width === 390, isMobile: width === 390, colorScheme, reducedMotion: "reduce",
    });
    test("keeps gradient, shadow and corner controls readable", async ({ page }, info) => {
      await open(page);
      const id = compact ? "demo-mobile" : "demo-hero";
      const style = {
        "background-image": "linear-gradient(135deg, #fbfcfa 0%, #e2f3ec 44%, #9ddaca 100%)",
        "box-shadow": "0 2px 8px #10251e1a, 0 10px 32px #10251e14",
        "border-radius": "18px 18px 8px 8px",
      };
      expect(await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: id, styles: style }] })).toMatchObject({ dropped: [] });
      await saved(page);
      if (compact) await page.getByRole("button", { name: "Show layers" }).click();
      await page.locator(`[data-row="${id}"]`).click();
      if (compact) await page.getByRole("button", { name: "Show properties" }).click();
      await page.getByTestId("viewport").focus();
      await page.keyboard.press("Shift+2");
      const strip = page.locator(".gradient-track");
      await expect(strip.getByRole("slider")).toHaveCount(3);
      await expect(page.locator(".effect")).toHaveCount(2);
      await expect(page.locator(".corner-grid input")).toHaveCount(4);
      await strip.evaluate(el => el.closest("section")!.scrollIntoView({ block: "start" }));
      await page.locator("#right-body").evaluate(el => el.scrollBy(0, -(el.querySelector(".inspector-head")?.clientHeight ?? 0)));
      const stop = strip.getByRole("slider").nth(1);
      await stop.focus();
      await stop.press("ArrowRight");
      await expect(stop).toHaveAttribute("aria-valuenow", "45");
      await expect(layer(page, id)).toHaveCSS("background-image", /45%/);
      await expect(stop.locator("span")).toHaveCSS("outline-style", "solid");
      await box(stop);
      await saved(page);
      await page.mouse.move(1, 1);
      await expect(page.getByTestId("pulse")).toHaveCount(0);
      await checkControls(page);
      await page.getByTestId("canvas-menu").click();
      await page.getByTestId("locale-ko").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "ko");
      await expect(page.getByRole("heading", { name: "토큰", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "색상점 추가" })).toBeVisible();
      await expect(page.getByRole("button", { name: "반전" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "그림자" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "테두리와 모서리" })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "배경 흐림" })).toBeVisible();
      await stop.focus();
      await stop.press("ArrowRight");
      await expect(stop).toHaveAttribute("aria-valuenow", "46");
      await expect(page.getByTestId("save-status")).toHaveText("저장됨");
      await checkControls(page);
      await page.screenshot({ path: info.outputPath(`gradient-${width}-${colorScheme}.png`), animations: "disabled" });
      if (compact) {
        await page.getByTestId("canvas-menu").click();
        await page.getByTestId("menu-present").click();
      } else {
        await page.getByRole("button", { name: "프레젠테이션", exact: true }).click();
      }
      const dialog = page.getByRole("dialog", { name: "프레젠테이션 미리보기" });
      await expect(dialog.getByRole("button", { name: "맞춤" })).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole("button", { name: "링크 표시" })).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole("button", { name: "인터랙티브 프로토타입 내보내기 (.html)" })).toBeInViewport({ ratio: 1 });
      await checkControls(page);
    });
  });
}

test("shows contrast, current bindings and editable token values together", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await open(page);
  for (const [kind, name, value] of [
    ["Color", "ink", "#15181c"], ["Color", "brand", "#0b6b45"], ["Spacing", "inset", "16px"],
    ["Radius", "button", "10px"], ["Font", "body", "system-ui"],
  ] as const) {
    if (name !== "ink") await page.getByRole("button", { name: "New token", exact: true }).click();
    await page.getByLabel("New token kind").selectOption(kind);
    await page.getByLabel("New token name").fill(name);
    await page.getByLabel("New token value").fill(value);
    await page.getByRole("button", { name: "Add", exact: true }).click();
  }
  await page.locator('[data-row="demo-hero"]').click();
  await page.keyboard.press("Shift+2");
  const button = await find(page, "Connect a repository", "button");
  await layer(page, button.id).click();
  const brand = page.getByRole("article", { name: "$color-brand" });
  await brand.getByRole("button", { name: "Fill", exact: true }).click();
  await expect(brand.getByRole("button", { name: "Fill", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".token-contrast")).toContainText("AA pass");
  await expect(page.locator(".token-contrast")).toContainText("AAA fail");
  await saved(page);
  await page.mouse.move(1, 1);
  await checkControls(page);
  await page.screenshot({ path: info.outputPath("tokens-1440-light.png"), animations: "disabled" });
  await page.getByTestId("canvas-menu").click();
  await page.getByTestId("locale-ko").click();
  await expect(page.locator(".token-contrast")).toContainText("대비");
  await expect(page.locator(".token-contrast")).toContainText("AA 통과");
  await expect(brand.getByRole("button", { name: "채우기" })).toHaveAttribute("aria-pressed", "true");
  await checkControls(page);
});
