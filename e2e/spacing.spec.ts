import type { Page } from "@playwright/test";
import { box, drag, expect, frame, layer, open, saved, stylesOf, test, tool } from "./support.ts";

const id = "spacing-stack";
const stack = (page: Page) => layer(page, id);
const commits = (page: Page) => page.evaluate(() => window.__commits);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__commits = 0;
    Object.assign(window, { __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      supportsFiber: true, renderers: new Map(), checkDCE() {}, inject: () => 1, onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, onCommitFiberRoot: () => { window.__commits += 1; },
    } });
  });
});

async function selectStack(page: Page, wrap = false) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node: {
    id, tag: "div", name: "Spacing stack",
    styles: { position: "absolute", left: 40, top: 40, width: 300, height: 200, display: "flex",
      "align-items": "flex-start", "align-content": "flex-start", "flex-wrap": wrap ? "wrap" : "nowrap",
      padding: "0px", gap: "0px", background: "#eee" },
    children: Array.from({ length: wrap ? 4 : 2 }, (_, i) => ({
      tag: "div", styles: { width: 116, height: 76, background: i % 2 ? "#999" : "#555" },
    })),
  } }] });
  await page.getByRole("searchbox", { name: "Search layers" }).fill("Spacing stack");
  await page.locator(`[data-row="${id}"]`).click();
  await page.keyboard.press("Shift+2");
  await expect.poll(async () => (await box(stack(page))).width).toBeCloseTo(600, 0);
  await saved(page);
}

test("zero padding has a separate hit area from resize, previews at zoom with no React commits and undoes once", async ({ page }) => {
  await selectStack(page);
  const left = await box(page.locator('[data-pad="left"]'));
  const edge = await box(page.locator('[data-handle="w"]'));
  expect(left.x).toBeGreaterThan(edge.x + edge.width);
  await page.mouse.move(left.cx, left.cy);
  await page.mouse.down();
  const before = await commits(page);
  expect(before).toBeGreaterThan(0);
  await page.mouse.move(left.cx + 40, left.cy, { steps: 12 });
  await expect(stack(page)).toHaveCSS("padding-left", "20px");
  expect((await stylesOf(page, id))["padding-left"]).toBe("0px");
  expect(await commits(page)).toBe(before);
  await page.mouse.up();
  expect(await stylesOf(page, id)).toMatchObject({ "padding-left": "20px", width: "300px", left: "40px" });
  expect(await commits(page)).toBeGreaterThan(before);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(stack(page)).toHaveCSS("padding-left", "0px");
  await drag(page, { x: edge.cx, y: edge.cy }, { x: edge.cx + 40, y: edge.cy });
  expect(await stylesOf(page, id)).toMatchObject({ "padding-left": "0px", width: "280px", left: "60px" });
});

test("wrapped gaps stay on their lines, cancel restores zero, and a locked stack has no grips", async ({ page }) => {
  await selectStack(page, true);
  const rows = page.locator('[data-gap="x"]:visible');
  const lines = page.locator('[data-gap="y"]:visible');
  await expect(rows).toHaveCount(2);
  await expect(lines).toHaveCount(1);
  const second = await box(rows.nth(1));
  const rev = (await frame(page, "demo-pricing")).rev;
  await page.mouse.move(second.cx, second.cy);
  await page.mouse.down();
  const before = await commits(page);
  expect(before).toBeGreaterThan(0);
  await page.mouse.move(second.cx + 28, second.cy, { steps: 6 });
  await expect(stack(page)).toHaveCSS("column-gap", "14px");
  await expect(rows.nth(1)).toHaveAttribute("data-value", "14px");
  expect(await commits(page)).toBe(before);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(stack(page)).toHaveCSS("column-gap", "0px");
  expect((await frame(page, "demo-pricing")).rev).toBe(rev);
  const between = await box(lines);
  await drag(page, { x: between.cx, y: between.cy }, { x: between.cx, y: between.cy + 24 });
  expect((await stylesOf(page, id)).gap).toBe("12px");
  await page.keyboard.press("ControlOrMeta+z");
  expect((await stylesOf(page, id)).gap).toBe("0px");
  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: id, locked: true }] });
  await expect(page.locator("[data-gap]:visible, [data-pad]:visible")).toHaveCount(0);
  await expect(page.getByRole("radio", { name: "Top left" })).toBeDisabled();
});

test("the alignment picker maps visual positions to both axes, supports arrows and follows a column gap", async ({ page }) => {
  await selectStack(page);
  const picker = page.getByRole("radiogroup", { name: "Alignment" });
  await expect(picker.getByRole("radio")).toHaveCount(9);
  await expect(picker.getByRole("radio", { name: "Top left" })).toBeChecked();
  await picker.getByRole("radio", { name: "Top right" }).click();
  expect(await stylesOf(page, id)).toMatchObject({ "align-items": "flex-start", "justify-content": "flex-end" });
  await page.keyboard.press("ArrowDown");
  const middle = picker.getByRole("radio", { name: "Middle right" });
  await expect(middle).toBeFocused();
  await expect(middle).toBeChecked();
  expect(await stylesOf(page, id)).toMatchObject({ "align-items": "center", "justify-content": "flex-end" });
  await page.getByRole("group", { name: "Direction" }).getByRole("button", { name: "Column" }).click();
  await picker.getByRole("radio", { name: "Top right" }).click();
  expect(await stylesOf(page, id)).toMatchObject({ "align-items": "flex-end", "justify-content": "flex-start" });
  await page.keyboard.press("ControlOrMeta+z");
  expect(await stylesOf(page, id)).toMatchObject({ "align-items": "center", "justify-content": "flex-end" });
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(picker.getByRole("radio", { name: "Top right" })).toBeChecked();
  const gap = await box(page.locator('[data-gap="y"]:visible'));
  await drag(page, { x: gap.cx, y: gap.cy }, { x: gap.cx + 12, y: gap.cy + 36 });
  expect((await stylesOf(page, id)).gap).toBe("18px");
});

test("a compact row keeps all four padding targets clear of its zero gap and restores on lost capture", async ({ page }) => {
  await selectStack(page);
  await page.keyboard.press("ControlOrMeta+0");
  const children = (await tool(page, "read_layers", { id, depth: 1 })).layer.children;
  await tool(page, "patch_layers", { ops: [
    { op: "update_style", nodeId: id, styles: { width: 232, height: 44 } },
    ...children.map((child: { id: string }) => ({ op: "update_style", nodeId: child.id, styles: { height: 44 } })),
  ] });
  await expect.poll(async () => (await box(stack(page))).width).toBeCloseTo(232, 0);
  const grips = page.locator("[data-pad]:visible, [data-gap]:visible");
  await expect(grips).toHaveCount(5);
  expect(await grips.evaluateAll((items) => items.filter((item) => {
    const { x, y, width, height } = item.getBoundingClientRect();
    return document.elementFromPoint(x + width / 2, y + height / 2) !== item;
  }).map((item) => item.getAttribute("data-pad") ?? "gap"))).toEqual([]);

  const gap = await box(page.locator('[data-gap="x"]:visible'));
  await page.mouse.move(gap.cx, gap.cy);
  await page.mouse.down();
  await page.mouse.move(gap.cx + 12, gap.cy, { steps: 4 });
  await expect(stack(page)).toHaveCSS("column-gap", "12px");
  const viewport = page.getByTestId("viewport");
  await viewport.evaluate((el) => el.addEventListener("pointermove", (e) => {
    if (e instanceof PointerEvent) el.releasePointerCapture(e.pointerId);
  }, { once: true }));
  await page.mouse.move(gap.cx + 13, gap.cy);
  await page.mouse.move(gap.cx + 14, gap.cy);
  await page.mouse.up();
  await expect(stack(page)).toHaveCSS("column-gap", "0px");
  await expect(page.locator(".overlay[data-spacing]")).toHaveCount(0);
  expect((await stylesOf(page, id)).gap).toBe("0px");
});

test("wrapped columns honor explicit gap axes and ignore out-of-flow and hidden children", async ({ page }) => {
  await selectStack(page, true);
  await tool(page, "patch_layers", { ops: [
    { op: "update_style", nodeId: id, styles: { "flex-direction": "column-reverse", gap: null, "row-gap": 6, "column-gap": 10 } },
    { op: "insert", parentId: id, node: { tag: "div", styles: { position: "absolute", top: 8, left: 30, width: 100, height: 100 } } },
    { op: "insert", parentId: id, node: { tag: "div", styles: { display: "none", width: 100, height: 100 } } },
  ] });
  const picker = page.getByRole("radiogroup", { name: "Alignment" });
  await expect(picker.getByRole("radio", { name: "Bottom left" })).toBeChecked();
  await picker.getByRole("radio", { name: "Top left" }).click();
  expect(await stylesOf(page, id)).toMatchObject({ "align-items": "flex-start", "justify-content": "flex-end" });
  await expect(page.locator('[data-gap="y"]:visible')).toHaveCount(2);
  const cross = await box(page.locator('[data-gap="x"]:visible'));
  await page.keyboard.down("Shift");
  await drag(page, { x: cross.cx, y: cross.cy }, { x: cross.cx + 30, y: cross.cy });
  await page.keyboard.up("Shift");
  expect(await stylesOf(page, id)).toMatchObject({ "row-gap": "6px", "column-gap": "24px" });
  await page.getByRole("combobox", { name: "Align", exact: true }).selectOption("stretch");
  await page.getByRole("combobox", { name: "Justify" }).selectOption("space-between");
  expect(await stylesOf(page, id)).toMatchObject({ "align-items": "stretch", "justify-content": "space-between" });
  await expect(picker.getByRole("radio", { checked: true })).toHaveCount(0);
});

test("dragging one axis of a two-value flex gap preserves the other spacing", async ({ page }) => {
  await selectStack(page, true);
  await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: id, styles: { gap: "8px 14px" } }] });
  const handle = await box(page.locator('[data-gap="x"]:visible').first());
  await drag(page, { x: handle.cx, y: handle.cy }, { x: handle.cx + 20, y: handle.cy });
  await expect(stack(page)).toHaveCSS("column-gap", "24px");
  await expect(stack(page)).toHaveCSS("row-gap", "8px");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(stack(page)).toHaveCSS("column-gap", "14px");
  await expect(stack(page)).toHaveCSS("row-gap", "8px");
});
