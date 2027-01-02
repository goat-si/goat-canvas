import { chromium, type Page } from "@playwright/test";
import { chromePicture, chromeScreenshot, findChrome } from "../mcp-server/chromeShot.ts";
import { createDemoDoc } from "../src/core/seed.ts";
import { expect, find, open, test, tool } from "./support.ts";

interface Shot { readonly dataUrl: string; readonly width: number; readonly height: number }
interface Part { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Compares a part of one picture with another picture: the largest difference of a color value, which pixels differ, and how many colors there are. */
const compare = (page: Page, whole: string, part: string, at: Part) => page.evaluate(async ([a, b, area]) => {
  const read = async (url: string, from: Part) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return context.getImageData(from.x, from.y, from.width, from.height).data;
  };
  const [left, right] = [await read(a, area), await read(b, { ...area, x: 0, y: 0 })];
  let [largest, differing] = [0, 0];
  const box = { left: area.width, top: area.height, right: -1, bottom: -1 };
  const colors = new Set<string>();
  for (let i = 0; i < left.length; i += 4) {
    const off = Math.max(...[0, 1, 2].map((j) => Math.abs(left[i + j]! - right[i + j]!)));
    if (off > 0) {
      const [x, y] = [(i / 4) % area.width, Math.floor(i / 4 / area.width)];
      largest = Math.max(largest, off);
      differing += 1;
      Object.assign(box, { left: Math.min(box.left, x), top: Math.min(box.top, y), right: Math.max(box.right, x), bottom: Math.max(box.bottom, y) });
    }
    colors.add(`${right[i]},${right[i + 1]},${right[i + 2]}`);
  }
  return { largest, differing, share: differing / (left.length / 4), box, colors: colors.size };
}, [whole, part, at] as const);

/** Blurred shadows are drawn in tiles. Without a graphics card their last digits depend on where a tile begins. Everything else is equal. */
const expectSame = (seen: Awaited<ReturnType<typeof compare>>) => expect(seen.largest <= 12 && seen.share < 0.01, JSON.stringify(seen)).toBe(true);

// The browser of the tests needs rights that some Linux machines give only to an installed one.
test.beforeAll(() => findChrome().then(() => {}, () => {
  process.env.CHROME_PATH = chromium.executablePath();
}));

test("an agent can ask for a part, a smaller picture, a sheet, or nothing if nothing changed", async ({ page }) => {
  await open(page);
  const whole = await tool<Shot & { key: string }>(page, "screenshot", { id: "demo-pricing" });
  expect(whole).toMatchObject({ width: 1280, height: 600, scale: 1 });

  const region = { x: 800, y: 100, width: 400, height: 300 };
  const part = await tool<Shot>(page, "screenshot", { id: "demo-pricing", region });
  expect(part).toMatchObject({ width: 400, height: 300 });
  const cut = await compare(page, whole.dataUrl, part.dataUrl, region);
  expectSame(cut);
  expect(cut.colors).toBeGreaterThan(20);

  const small = await tool<Shot>(page, "screenshot", { id: "demo-pricing", maxWidth: 640 });
  expect(small).toMatchObject({ width: 640, height: 300, scale: 0.5 });
  expect((await compare(page, small.dataUrl, small.dataUrl, { x: 0, y: 0, width: 640, height: 300 })).colors).toBeGreaterThan(20);

  const button = await find(page, "Choose Team", "button");
  const [{ bounds }] = (await tool(page, "measure_layers", { ids: [button.id], fields: ["bounds"] })).nodes;
  const around = await tool<Shot>(page, "screenshot", { id: button.id, pad: 24 });
  expect(around.width).toBe(Math.ceil(bounds.width) + 48);
  const place = { x: Math.round(bounds.x) - 24, y: Math.round(bounds.y) - 24, width: around.width, height: around.height };
  if (Number.isInteger(bounds.x) && Number.isInteger(bounds.y)) expectSame(await compare(page, whole.dataUrl, around.dataUrl, place));

  const sheet = await tool(page, "screenshot", { id: "page-1" });
  expect(sheet.ids).toEqual(["demo-hero", "demo-pricing", "demo-mobile"]);
  expect(Math.max(sheet.width, sheet.height)).toBeLessThanOrEqual(2000);
  expect((await compare(page, sheet.dataUrl, sheet.dataUrl, { x: 0, y: 0, width: sheet.width, height: sheet.height })).colors).toBeGreaterThan(100);

  expect(await tool(page, "screenshot", { id: "demo-pricing", unless: whole.key })).toEqual({ id: "demo-pricing", key: whole.key, unchanged: true });
  await tool(page, "patch_layers", { ops: [{ op: "update_text", find: "Choose Team", text: "Choose this plan" }] });
  expect(await tool(page, "screenshot", { id: "page-1", unless: sheet.key })).toMatchObject({ ids: ["demo-pricing"], unchangedIds: ["demo-hero", "demo-mobile"] });
});

test("the file server cuts a part out of the same picture, and shrinks it", async ({ page }) => {
  const doc = createDemoDoc();
  const layer = Object.values(doc.nodes).find((node) => node.text === "Choose Team")!.id;
  const region = { x: 800, y: 100, width: 400, height: 300 };
  const [whole, same, part, small, sheet, single] = await Promise.all([
    chromeScreenshot(doc, "demo-pricing", 1), chromePicture(doc, { ids: ["demo-pricing"], scale: 1 }), chromePicture(doc, { ids: ["demo-pricing"], scale: 1, region }),
    chromePicture(doc, { ids: ["demo-pricing"], scale: 1, maxWidth: 640 }), chromePicture(doc, { ids: ["demo-hero", layer, "demo-mobile"], scale: 1 }), chromeScreenshot(doc, layer, 1),
  ]);
  await page.goto("about:blank");
  expectSame(await compare(page, whole.dataUrl, same.dataUrl, { x: 0, y: 0, width: 1280, height: 600 }));
  expect(part).toMatchObject({ width: 400, height: 300 });
  expectSame(await compare(page, whole.dataUrl, part.dataUrl, region));
  expect(small).toMatchObject({ width: 640, height: 300 });
  expect(single.width).toBe(354);
  expect((await compare(page, sheet.dataUrl, sheet.dataUrl, { x: 0, y: 0, width: sheet.width, height: sheet.height })).colors).toBeGreaterThan(100);
});

/** How much a picture covers: at a corner, in the middle, and as the share of pixels that are fully clear, outside and inside a frame of `pad`. */
const cover = (page: Page, { dataUrl }: Shot, pad: number) => page.evaluate(async ([url, edge]) => {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  const seen = { around: 0, inside: 0 };
  for (let y = 0; y < image.height; y += 1) for (let x = 0; x < image.width; x += 1) {
    if (data[(y * image.width + x) * 4 + 3]! > 0) seen[x < edge || y < edge || x >= image.width - edge || y >= image.height - edge ? "around" : "inside"] += 1;
  }
  return { ...seen, whole: (image.width - 2 * edge) * (image.height - 2 * edge) };
}, [dataUrl, pad] as const);

test("a picture without a ground shows the layer and nothing around it, in the app and in the file server", async ({ page }) => {
  await open(page);
  const doc = createDemoDoc();
  const layer = Object.values(doc.nodes).find((node) => node.text === "Choose Team")!.id;
  const button = (await tool(page, "find_layers", { query: "Choose Team", tag: "button" })).layers[0].id;
  const request = { pad: 40, scale: 1 };
  const shots = [
    await tool(page, "screenshot", { id: button, background: "transparent", ...request }),
    await chromePicture(doc, { ids: [layer], transparent: true, ...request }),
  ];
  // The layer does not have to begin at a whole pixel, so its edge can be drawn a little outside.
  for (const shot of shots) {
    const { around, inside, whole } = await cover(page, shot, 38);
    expect(around).toBe(0);
    expect(inside / whole).toBeGreaterThan(0.9);
  }
  // With a ground, the same place is covered everywhere.
  const ground = await cover(page, await tool(page, "screenshot", { id: button, ...request }), 38);
  expect(ground.around).toBeGreaterThan(0);
});
