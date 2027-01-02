import { box, expect, frame, layer, open, realId, row, saved, stylesOf, test, tool } from "./support.ts";

const columns = 32;
const rows = 16;
const pitch = 32;
const size = 28;

test("renders, selects and drags among 512 layers without rewriting other artboards", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);

  // Each artboard owns a shadow tree. Observe the existing ones before inserting the grid.
  const monitor = await page.evaluateHandle(() => {
    const hosts = [...document.querySelectorAll(".artboard-host")];
    let writes = 0;
    const observer = new MutationObserver((records) => { writes += records.length; });
    for (const host of hosts) {
      observer.observe(host.shadowRoot!, { subtree: true, attributes: true, childList: true, characterData: true });
    }
    return () => {
      writes += observer.takeRecords().length;
      observer.disconnect();
      return { writes, connected: hosts.filter((host) => host.isConnected).length, total: hosts.length };
    };
  });

  const children = Array.from({ length: columns * rows }, (_, i) => ({
    id: `tile-${i}`, name: `Tile ${i}`, tag: "div",
    styles: {
      position: "absolute", left: i % columns * pitch, top: Math.floor(i / columns) * pitch,
      width: size, height: size, background: "#3355ff",
    },
  }));
  const grid = {
    id: "perf-grid", name: "Grid", tag: "div", children,
    styles: { left: 1360, top: 940, width: columns * pitch, height: rows * pitch, background: "#fff" },
  };
  const tile = children[6 * columns + 8]!;
  // Wall times include bridge/input dispatch and two animation frames for the UI to settle.
  const renderStart = performance.now();
  const result = await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "page-1", node: grid }] });
  await box(layer(page, grid.id));
  const renderMs = Math.round(performance.now() - renderStart);
  const target = layer(page, tile.id);
  expect(result).toMatchObject({ created: [realId(page, grid.id)], dropped: [] });
  expect((await frame(page, grid.id)).layers).toBe(children.length);
  await expect(layer(page, grid.id).locator("[data-layer-id]")).toHaveCount(children.length);
  await saved(page);

  await row(page, grid.id).click();
  await page.keyboard.press("Shift+2");
  await page.keyboard.press("Escape");
  const start = await box(target);
  const siblings = await target.evaluateHandle((tile) => {
    const observer = new MutationObserver((records) => {
      unrelated += records.filter((record) => record.target !== tile).length;
    });
    let unrelated = 0;
    observer.observe(tile.parentElement!, { attributes: true, childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      return unrelated;
    };
  });
  const selectStart = performance.now();
  await page.mouse.click(start.cx, start.cy);
  await box(page.getByTestId("selection-box"));
  const selectMs = Math.round(performance.now() - selectStart);
  const expectTileSelected = async () => expect((await tool(page, "read_selection")).selection).toMatchObject([
    { id: realId(page, tile.id), frameId: realId(page, grid.id), kind: "layer" },
  ]);
  await expectTileSelected();

  // Land on grid lines so the normal snapping path stays enabled at any zoom.
  const zoom = start.width / size;
  const dx = 6 * pitch;
  const dy = 3 * pitch;
  const dragStart = performance.now();
  await page.mouse.down();
  const sampler = await page.evaluateHandle(() => {
    const intervals: number[] = [];
    let previous: number | undefined;
    const tick = (now: number) => {
      if (previous !== undefined) intervals.push(now - previous);
      previous = now;
      animation = requestAnimationFrame(tick);
    };
    let animation = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(animation);
      return intervals;
    };
  });
  await page.mouse.move(start.cx + dx * zoom, start.cy + dy * zoom, { steps: 40 });
  const intervals = (await sampler.evaluate((stop) => stop())).sort((a, b) => a - b);
  const preview = await box(target);
  const dropStart = performance.now();
  await page.mouse.up();
  const end = await box(target);
  const settled = performance.now();
  const dragMs = Math.round(settled - dragStart);
  const dropMs = Math.round(settled - dropStart);
  await saved(page);
  const other = await monitor.evaluate((stop) => stop());
  const siblingWrites = await siblings.evaluate((stop) => stop());
  expect(intervals.length).toBeGreaterThan(0);
  const percentile = (p: number) => Number(intervals[Math.ceil(intervals.length * p) - 1]!.toFixed(1));
  console.log(JSON.stringify({
    layers: children.length, renderMs, selectMs, dragMs, dropMs, frames: intervals.length,
    frameP50Ms: percentile(0.5), frameP95Ms: percentile(0.95), unrelatedWrites: other.writes + siblingWrites,
  }));

  expect(other.total).toBeGreaterThan(0);
  expect(other.connected).toBe(other.total);
  expect(other.writes).toBe(0);
  expect(siblingWrites).toBe(0);
  await expectTileSelected();
  for (const position of [preview, end]) {
    expect(position.x - start.x).toBeCloseTo(dx * zoom, 0);
    expect(position.y - start.y).toBeCloseTo(dy * zoom, 0);
  }
  expect(await stylesOf(page, tile.id)).toMatchObject({
    left: `${tile.styles.left + dx}px`, top: `${tile.styles.top + dy}px`,
  });

  // The list renders only a window, but selections and keyboard navigation stay reachable.
  const tree = page.getByRole("tree");
  const selected = tree.locator(row(page, tile.id));
  await expect(selected).toBeInViewport();
  expect(await tree.getByRole("treeitem").count()).toBeLessThan(100);
  await tree.evaluate((list) => { list.scrollTop = list.scrollHeight; });
  const last = tree.locator(row(page, "tile-511"));
  await expect(last).toBeInViewport();
  await last.press("ArrowUp");
  await expect(tree.locator(row(page, "tile-510"))).toBeFocused();
  await page.getByPlaceholder("Search layers").fill("Tile 313");
  await expect(tree.locator(row(page, "tile-313"))).toBeInViewport();
});

test("free previews preserve authored transforms through cancel and release", async ({ page }) => {
  await open(page);
  const id = "tilted";
  const styles = {
    position: "absolute", left: 40, top: 40, width: 120, height: 80, background: "#3355ff",
    transform: "rotate(12deg) scale(0.8)", translate: "10% 6px", opacity: "0.8", rotate: "20deg", scale: "1.2 0.9",
  };
  await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node: { id, tag: "div", styles } }] });
  const target = layer(page, id);
  const start = await box(target);
  const read = () => target.evaluate(({ style }: HTMLElement) => ({
    transform: style.transform, translate: style.translate, opacity: style.opacity, left: style.left, top: style.top,
    rotate: style.rotate, scale: style.scale,
  }));
  const authored = await read();
  expect(authored).toMatchObject({ transform: styles.transform, translate: styles.translate, opacity: styles.opacity, rotate: styles.rotate, scale: styles.scale });
  for (const cancel of [true, false]) {
    await page.mouse.move(start.cx, start.cy);
    await page.mouse.down();
    await page.mouse.move(start.cx + 62, start.cy + 32, { steps: 5 });
    const preview = await box(target);
    const moving = await read();
    expect(moving.transform).toMatch(/^translate3d\(/);
    expect(moving).toMatchObject({ translate: authored.translate, opacity: authored.opacity, left: authored.left, top: authored.top });
    expect(preview.width).toBeCloseTo(start.width, 1);
    expect(preview.height).toBeCloseTo(start.height, 1);
    expect(preview.x - start.x).toBeCloseTo(62, -1);
    expect(preview.y - start.y).toBeCloseTo(32, -1);
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    const end = await box(target);
    expect(end.x).toBeCloseTo(cancel ? start.x : preview.x, 1);
    expect(end.y).toBeCloseTo(cancel ? start.y : preview.y, 1);
    const { left, top } = await stylesOf(page, id);
    expect(await read()).toEqual(cancel ? authored : { ...authored, left, top });
  }
});

test("moving an SVG drawing keeps its presentation transform and child geometry", async ({ page }) => {
  await open(page);
  const id = "drawing";
  const node = {
    id, tag: "svg", attrs: { transform: "scale(0.75)" },
    styles: { position: "absolute", left: 40, top: 40, width: 120, height: 80 },
    children: [{ tag: "rect", attrs: { width: 120, height: 80, fill: "#3355ff" } }],
  };
  await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node }] });
  const drawing = layer(page, id);
  const rect = drawing.locator("rect");
  const start = await box(rect);
  await page.mouse.move(start.cx, start.cy);
  await page.mouse.down();
  await page.mouse.move(start.cx + 48, start.cy + 24, { steps: 4 });
  const preview = await box(rect);
  expect(await drawing.evaluate((el: SVGElement) => el.style.transform)).toMatch(/^translate3d\(/);
  expect(preview.width).toBeCloseTo(start.width, 1);
  expect(preview.x - start.x).toBeCloseTo(48, -1);
  await page.mouse.up();
  await expect(drawing).toHaveAttribute("transform", node.attrs.transform);
  expect(await drawing.evaluate((el: SVGElement) => el.style.transform)).toBe("");
  const end = await box(rect);
  expect(end.x).toBeCloseTo(preview.x, 1);
  expect(end.y).toBeCloseTo(preview.y, 1);
});
