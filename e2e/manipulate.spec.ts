import type { Page } from "@playwright/test";
import { box, drag, expect, find, frame, layer, open, realId, saved, stylesOf, test, tool } from "./support.ts";

declare global {
  interface Window {
    __commits: number;
    __frames: number[];
  }
}

/** Counts real React commits in the built app through the hook that React's own developer tools use. */
async function countCommits(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__commits = 0;
    Object.assign(window, { __REACT_DEVTOOLS_GLOBAL_HOOK__: { supportsFiber: true, renderers: new Map(), checkDCE() {}, inject: () => 1, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, onCommitFiberRoot: () => { window.__commits += 1; } } });
  });
}
const commits = (page: Page) => page.evaluate(() => window.__commits);

/** An artboard with one free box, at a known place. */
async function freeBox(page: Page): Promise<string> {
  const { created } = await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node: { tag: "div", name: "Free box", styles: { position: "absolute", left: 40, top: 40, width: 120, height: 80, background: "#3355ff" } } }] });
  return created[0];
}

test("drags at frame rate without a single React commit, and one undo takes it back", async ({ page }) => {
  await countCommits(page);
  await open(page);
  const id = await freeBox(page);
  const target = layer(page, id);
  const start = await box(target);
  await page.mouse.click(start.cx, start.cy);
  await expect(page.getByTestId("selection-box")).toBeVisible();
  await saved(page);
  expect(await commits(page), "the counter works").toBeGreaterThan(0);
  const zoom = start.width / 120;

  await page.mouse.move(start.cx, start.cy);
  await page.mouse.down();
  await page.mouse.move(start.cx + 5, start.cy + 5);
  const before = await commits(page);
  await page.evaluate(() => {
    window.__frames = [];
    let last = performance.now();
    const tick = (now: number) => {
      window.__frames.push(now - last);
      last = now;
      if (window.__frames.length < 2000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.mouse.move(start.cx + 90, start.cy + 60, { steps: 90 });
  const during = await commits(page);
  const frames = await page.evaluate(() => window.__frames.slice(1));
  expect(during - before, "React commits while dragging").toBe(0);
  const moving = await box(target);
  expect(moving.x - start.x).toBeCloseTo(90, -1);
  await page.mouse.up();
  expect(await commits(page)).toBeGreaterThan(during);

  const sorted = [...frames].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  test.info().annotations.push({ type: "frame times", description: `${frames.length} frames, median ${median.toFixed(1)} ms, p95 ${sorted[Math.floor(sorted.length * 0.95)]!.toFixed(1)} ms` });
  expect(median, "median frame time in ms").toBeLessThan(18);

  const styles = await stylesOf(page, id);
  expect(Number.parseInt(styles.left!)).toBeCloseTo(40 + 90 / zoom, -1);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await stylesOf(page, id)).toMatchObject({ left: "40px", top: "40px" });
  await page.keyboard.press("ControlOrMeta+Shift+z");
  expect((await stylesOf(page, id)).left).toBe(styles.left);
});

test("resizes from every handle as one undo step each", async ({ page }) => {
  await open(page);
  const id = await freeBox(page);
  const start = await box(layer(page, id));
  await page.mouse.click(start.cx, start.cy);
  const zoom = start.width / 120;
  const changes: Record<string, Record<string, number>> = {
    e: { width: 1 }, w: { width: -1, left: 1 }, s: { height: 1 }, n: { height: -1, top: 1 }, se: { width: 1, height: 1 }, nw: { width: -1, height: -1, left: 1, top: 1 }, ne: { width: 1, height: -1, top: 1 }, sw: { width: -1, height: 1, left: 1 },
  };
  const from: Record<string, number> = { width: 120, height: 80, left: 40, top: 40 };
  for (const [handle, change] of Object.entries(changes)) {
    const grip = await box(page.locator(`[data-handle="${handle}"]`));
    await drag(page, { x: grip.cx, y: grip.cy }, { x: grip.cx + 12, y: grip.cy + 12 });
    const styles = await stylesOf(page, id);
    for (const name of Object.keys(from)) expect(Math.abs(Number.parseInt(styles[name]!) - (from[name]! + (change[name] ?? 0) * (12 / zoom))), `${handle} ${name}`).toBeLessThan(1.5);
    await page.keyboard.press("ControlOrMeta+z");
    expect(await stylesOf(page, id), handle).toMatchObject({ width: "120px", height: "80px", left: "40px", top: "40px" });
  }
});

test("moves and resizes artboards, and Escape cancels a drag", async ({ page }) => {
  await open(page);
  const label = page.locator('[data-label-for="demo-pricing"]');
  const at = await box(label);
  const before = await frame(page, "demo-pricing");
  await drag(page, { x: at.x + 10, y: at.cy }, { x: at.x + 60, y: at.cy + 40 });
  const moved = await frame(page, "demo-pricing");
  expect(moved.x).toBeGreaterThan(before.x + 40);
  expect(moved.y).toBeGreaterThan(before.y + 30);
  const grip = await box(page.locator('[data-handle="se"]'));
  await drag(page, { x: grip.cx, y: grip.cy }, { x: grip.cx + 20, y: grip.cy + 30 });
  expect((await frame(page, "demo-pricing")).width).toBeGreaterThan(before.width + 15);
  const rev = (await frame(page, "demo-pricing")).rev;
  const again = await box(label);
  await page.mouse.move(again.x + 10, again.cy);
  await page.mouse.down();
  await page.mouse.move(again.x + 120, again.cy + 90, { steps: 5 });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect((await frame(page, "demo-pricing")).rev).toBe(rev);
  expect((await box(label)).x).toBeCloseTo(again.x, 0);
});

test("carries a layer in the flow to a new place and to another artboard", async ({ page }) => {
  await open(page);
  const list = await find(page, "Included", "ul");
  const children = async (id: string) => (await tool(page, "read_layers", { id, depth: 1 })).layer.children.map((child: { id: string }) => child.id);
  const order = await children(list.id);
  const item = order[0];
  const from = await box(layer(page, item));
  const last = await box(layer(page, order[3]));
  // The row itself is behind its text, so it is chosen in the layer list and dragged on the canvas.
  await page.getByRole("searchbox", { name: "Search layers" }).fill("Unlimited repositories");
  await page.getByRole("tree").locator(`[data-row="${item}"]`).click();
  await page.getByRole("searchbox", { name: "Search layers" }).fill("");
  await drag(page, { x: from.cx, y: from.cy }, { x: last.cx, y: last.y + last.height - 1 });
  expect(await children(list.id)).toEqual([...order.slice(1), item]);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await children(list.id)).toEqual(order);

  const button = await find(page, "Choose Team", "button");
  const target = await find(page, "Pitch");
  const source = await box(layer(page, button.id));
  await page.mouse.click(source.cx, source.cy);
  const headline = await box(layer(page, (await find(page, "Release notes, drafted")).id));
  await drag(page, { x: source.cx, y: source.cy }, { x: headline.x + 200, y: headline.y + 6 }, 20);
  expect((await children(target.id))[0]).toBe(button.id);
  expect((await tool(page, "read_layers", { id: button.id })).frameId).toBe("demo-hero");
});

test("changes padding and gap by their handles", async ({ page }) => {
  await open(page);
  const actions = await find(page, "Actions", "div");
  await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: actions.id, styles: { padding: 24 } }] });
  await page.getByRole("searchbox", { name: "Search layers" }).fill("Actions");
  await page.locator(`[data-row="${actions.id}"]`).click();
  await page.keyboard.press("Shift+2");
  await page.waitForTimeout(400);
  const zoom = (await box(layer(page, actions.id))).height / (await layer(page, actions.id).evaluate((element) => (element as HTMLElement).offsetHeight));
  const pad = await box(page.locator('[data-pad="left"]'));
  await drag(page, { x: pad.cx, y: pad.cy }, { x: pad.cx + 20, y: pad.cy });
  expect(Math.abs(Number.parseInt((await stylesOf(page, actions.id))["padding-left"]!) - (24 + 20 / zoom))).toBeLessThan(1.5);
  const gap = await box(page.locator('[data-gap="x"]').first());
  await drag(page, { x: gap.cx, y: gap.cy }, { x: gap.cx + 16, y: gap.cy });
  expect(Math.abs(Number.parseInt((await stylesOf(page, actions.id)).gap!) - (12 + 16 / zoom))).toBeLessThan(1.5);
});

test("selects several layers with a marquee, then nudges, duplicates, copies, pastes and deletes them", async ({ page }) => {
  await open(page);
  const { created } = await tool(page, "patch_layers", { ops: [
    { op: "insert", parentId: "page-1", node: { id: "lab", tag: "div", name: "Lab", styles: { left: 0, top: 960, width: 600, height: 300, background: "#ffffff" }, children: [
      { id: "one", tag: "div", name: "One", styles: { position: "absolute", left: 60, top: 60, width: 80, height: 80, background: "#111" } },
      { id: "two", tag: "div", name: "Two", styles: { position: "absolute", left: 200, top: 60, width: 80, height: 80, background: "#555" } },
      { id: "far", tag: "div", name: "Far", styles: { position: "absolute", left: 480, top: 200, width: 80, height: 80, background: "#999" } },
    ] } },
  ] });
  expect(created).toEqual([realId(page, "lab")]);
  await page.keyboard.press("Shift+1");
  await page.waitForTimeout(400);
  const one = await box(layer(page, "one"));
  const two = await box(layer(page, "two"));
  await drag(page, { x: one.x - 12, y: one.y - 12 }, { x: two.x + two.width + 8, y: two.y + two.height + 8 });
  const selected = async () => (await tool(page, "read_selection")).selection.map((item: { id: string }) => item.id);
  expect(await selected()).toEqual([realId(page, "one"), realId(page, "two")]);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  expect(await stylesOf(page, "one")).toMatchObject({ left: "61px", top: "70px" });
  expect(await stylesOf(page, "two")).toMatchObject({ left: "201px", top: "70px" });
  const count = async () => (await frame(page, "lab")).layers;
  await page.keyboard.press("ControlOrMeta+d");
  expect(await count()).toBe(5);
  expect(await selected()).not.toContain(realId(page, "one"));
  await page.keyboard.press("Backspace");
  expect(await count()).toBe(3);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await count()).toBe(5);
  const far = await box(layer(page, "far"));
  await page.mouse.click(far.cx, far.cy);
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ControlOrMeta+v");
  expect(await count()).toBe(6);
  expect(await stylesOf(page, (await selected())[0])).toMatchObject({ left: "480px" });
});

test("leaves hidden and locked layers alone on the canvas", async ({ page }) => {
  await open(page);
  const id = await freeBox(page);
  const at = await box(layer(page, id));
  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: id, locked: true }] });
  await drag(page, { x: at.cx, y: at.cy }, { x: at.cx + 50, y: at.cy + 50 });
  expect(await stylesOf(page, id)).toMatchObject({ left: "40px", top: "40px" });
  // The layer list still reaches what is inside a locked box, but nothing there may change it.
  const { created } = await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: id, node: { tag: "p", name: "Inside", text: "Inside" } }], overrideLocked: true });
  await page.getByRole("searchbox", { name: "Search layers" }).fill("Inside");
  await page.locator(`[data-row="${created[0]}"]`).click();
  await expect(page.getByText("Inside a locked layer")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Width", exact: true })).toBeDisabled();
  await page.getByTestId("viewport").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type("zzz");
  await page.keyboard.press("Backspace");
  await expect(layer(page, created[0])).toHaveText("Inside");
  await expect(page.locator('[data-handle="se"]')).toBeHidden();
  await page.getByRole("searchbox", { name: "Search layers" }).fill("");
  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: id, hidden: true }], overrideLocked: true });
  await expect(layer(page, id)).toBeHidden();
});
