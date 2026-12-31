import { box, expect, frame, layer, open, saved, stylesOf, test, tool } from "./support.ts";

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
  const target = layer(page, tile.id);
  // Wall times include bridge/input dispatch and two animation frames for the UI to settle.
  const renderStart = performance.now();
  const result = await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "page-1", node: grid }] });
  await box(layer(page, grid.id));
  const renderMs = Math.round(performance.now() - renderStart);
  expect(result).toMatchObject({ created: [grid.id], dropped: [] });
  expect((await frame(page, grid.id)).layers).toBe(children.length);
  await expect(layer(page, grid.id).locator("[data-layer-id]")).toHaveCount(children.length);
  await saved(page);

  await page.locator(`[data-row="${grid.id}"]`).click();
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
    { id: tile.id, frameId: grid.id, kind: "layer" },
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
  const selected = tree.locator(`[data-row="${tile.id}"]`);
  await expect(selected).toBeInViewport();
  expect(await tree.getByRole("treeitem").count()).toBeLessThan(100);
  await tree.evaluate((list) => { list.scrollTop = list.scrollHeight; });
  const last = tree.locator('[data-row="tile-511"]');
  await expect(last).toBeInViewport();
  await last.press("ArrowUp");
  await expect(tree.locator('[data-row="tile-510"]')).toBeFocused();
  await page.getByPlaceholder("Search layers").fill("Tile 313");
  await expect(tree.locator('[data-row="tile-313"]')).toBeInViewport();
});
