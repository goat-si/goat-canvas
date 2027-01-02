import type { Page } from "@playwright/test";
import { box, expect, open, saved, test } from "./support.ts";

const paste = (page: Page, type: string, text: string) => page.evaluate(([kind, value]) => {
  const data = new DataTransfer();
  data.setData(kind!, value!);
  document.querySelector("[data-testid=viewport]")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}, [type, text]);

const color = (r: number, g: number, b: number) => ({ type: "SOLID", color: { r, g, b } });
const CARD = {
  type: "FRAME", name: "Plan card", width: 300, height: 120, x: 0, y: 0, cornerRadius: 12, fills: [color(0.9, 0.95, 1)], strokes: [color(0, 0, 0.5)], strokeWeight: 2,
  layoutMode: "HORIZONTAL", itemSpacing: 20, paddingLeft: 24, counterAxisAlignItems: "CENTER",
  children: [
    { type: "ELLIPSE", name: "Mark", x: 24, y: 40, width: 40, height: 40, fills: [color(0, 0.4, 0.3)] },
    { type: "TEXT", name: "Plan", x: 84, y: 48, width: 90, height: 24, characters: "Team plan", fontSize: 18, fontName: { family: "Inter", style: "Bold" }, textAutoResize: "WIDTH_AND_HEIGHT", fills: [color(0, 0, 0)] },
  ],
};

test("a design copied elsewhere arrives with its layout, and undo takes it away in one step", async ({ page }) => {
  await open(page);
  await page.locator('[data-row="demo-pricing"]').click();
  await paste(page, "text/plain", JSON.stringify(CARD));
  const card = page.locator('[data-layer-id]').filter({ has: page.getByText("Team plan", { exact: true }) }).last();
  const text = page.getByText("Team plan", { exact: true });
  await expect(text).toHaveCSS("font-weight", "700");
  await expect(card).toHaveCSS("background-color", "rgb(230, 242, 255)");
  await expect(page.locator(".inspector-head h2")).toHaveText("Plan card");
  const [outer, mark, words] = [await box(card), await box(card.locator("> div")), await box(text)];
  const zoom = outer.width / 300;
  expect(outer.height / zoom).toBeCloseTo(120, 0);
  // The stroke takes 2px inside the card, and then comes the padding.
  expect((mark.x - outer.x) / zoom).toBeCloseTo(26, 0);
  expect((words.x - mark.x) / zoom).toBeCloseTo(60, 0);
  expect(mark.cy).toBeCloseTo(outer.cy, 0);
  expect(words.cy).toBeCloseTo(outer.cy, 0);
  await saved(page);
  await page.getByTestId("viewport").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(text).toHaveCount(0);
});

test("drawn shapes keep their places, and a drawing file is pasted as one layer", async ({ page }) => {
  await open(page);
  await page.locator('[data-row="demo-pricing"]').click();
  const shape = { strokeColor: "#1e1e1e", backgroundColor: "#ffec99", strokeWidth: 2, opacity: 100 };
  await paste(page, "text/plain", JSON.stringify({ elements: [
    { ...shape, type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
    { ...shape, type: "arrow", x: 100, y: 30, width: 80, height: 0, points: [[0, 0], [80, 0]] },
    { ...shape, type: "diamond", x: 180, y: 0, width: 80, height: 60 },
  ] }));
  await expect(page.locator(".inspector-head h2")).toHaveText("Pasted design");
  const row = page.locator('[role="treeitem"]');
  await page.locator(".twist").and(page.getByRole("button", { name: "Open Pasted design" })).click();
  await expect(row.filter({ hasText: /^(Rectangle|Arrow|Diamond)$/ })).toHaveCount(3);
  await page.locator('[data-row="demo-mobile"]').click();
  await paste(page, "image/svg+xml", '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" fill="#165abc"/></svg>');
  await expect(page.locator(".inspector-head p")).toHaveText("Drawing");
  await saved(page);
});
