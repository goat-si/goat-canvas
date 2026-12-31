import type { Page } from "@playwright/test";
import { box, expect, layer, open, saved, test, tool } from "./support.ts";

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
      await checkControls(page);
      await page.screenshot({ path: info.outputPath(`gradient-${width}-${colorScheme}.png`), animations: "disabled" });
    });
  });
}
