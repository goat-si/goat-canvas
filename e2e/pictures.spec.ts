import { chromium, type Page } from "@playwright/test";
import { chromePicture, chromeScreenshot } from "../mcp-server/chromeShot.ts";
import { createDemoDoc } from "../src/core/seed.ts";
import { expect, find, open, test, tool } from "./support.ts";

interface Shot { readonly dataUrl: string; readonly width: number; readonly height: number }
interface Part { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Compares a part of one picture with another picture. Answers the largest difference of a color value, and how many colors there are. */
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
  let largest = 0;
  const colors = new Set<string>();
  for (let i = 0; i < left.length; i += 4) {
    for (let j = 0; j < 3; j += 1) largest = Math.max(largest, Math.abs(left[i + j]! - right[i + j]!));
    colors.add(`${right[i]},${right[i + 1]},${right[i + 2]}`);
  }
  return { largest, colors: colors.size };
}, [whole, part, at] as const);

test("an agent can ask for a part, a smaller picture, a sheet, or nothing if nothing changed", async ({ page }) => {
  await open(page);
  const whole = await tool<Shot & { key: string }>(page, "screenshot", { id: "demo-pricing" });
  expect(whole).toMatchObject({ width: 1280, height: 600, scale: 1 });

  const region = { x: 800, y: 100, width: 400, height: 300 };
  const part = await tool<Shot>(page, "screenshot", { id: "demo-pricing", region });
  expect(part).toMatchObject({ width: 400, height: 300 });
  const cut = await compare(page, whole.dataUrl, part.dataUrl, region);
  expect(cut.largest).toBe(0);
  expect(cut.colors).toBeGreaterThan(20);

  const small = await tool<Shot>(page, "screenshot", { id: "demo-pricing", maxWidth: 640 });
  expect(small).toMatchObject({ width: 640, height: 300, scale: 0.5 });
  expect((await compare(page, small.dataUrl, small.dataUrl, { x: 0, y: 0, width: 640, height: 300 })).colors).toBeGreaterThan(20);

  const button = await find(page, "Choose Team", "button");
  const [{ bounds }] = (await tool(page, "measure_layers", { ids: [button.id], fields: ["bounds"] })).nodes;
  const around = await tool<Shot>(page, "screenshot", { id: button.id, pad: 24 });
  expect(around.width).toBe(Math.ceil(bounds.width) + 48);
  const place = { x: Math.round(bounds.x) - 24, y: Math.round(bounds.y) - 24, width: around.width, height: around.height };
  if (Number.isInteger(bounds.x) && Number.isInteger(bounds.y)) expect((await compare(page, whole.dataUrl, around.dataUrl, place)).largest).toBe(0);

  const sheet = await tool(page, "screenshot", { id: "page-1" });
  expect(sheet.ids).toEqual(["demo-hero", "demo-pricing", "demo-mobile"]);
  expect(Math.max(sheet.width, sheet.height)).toBeLessThanOrEqual(2000);
  expect((await compare(page, sheet.dataUrl, sheet.dataUrl, { x: 0, y: 0, width: sheet.width, height: sheet.height })).colors).toBeGreaterThan(100);

  expect(await tool(page, "screenshot", { id: "demo-pricing", unless: whole.key })).toEqual({ id: "demo-pricing", key: whole.key, unchanged: true });
  await tool(page, "patch_layers", { ops: [{ op: "update_text", find: "Choose Team", text: "Choose this plan" }] });
  expect(await tool(page, "screenshot", { id: "page-1", unless: sheet.key })).toMatchObject({ ids: ["demo-pricing"], unchangedIds: ["demo-hero", "demo-mobile"] });
});

test("the file server cuts and shrinks as the app does", async ({ page }) => {
  process.env.CHROME_PATH = chromium.executablePath();
  const doc = createDemoDoc();
  const layer = Object.values(doc.nodes).find((node) => node.text === "Choose Team")!.id;
  const region = { x: 800, y: 100, width: 400, height: 300 };
  const [whole, same, part, small, sheet, single] = await Promise.all([
    chromeScreenshot(doc, "demo-pricing", 1), chromePicture(doc, { ids: ["demo-pricing"], scale: 1 }), chromePicture(doc, { ids: ["demo-pricing"], scale: 1, region }),
    chromePicture(doc, { ids: ["demo-pricing"], scale: 1, maxWidth: 640 }), chromePicture(doc, { ids: ["demo-hero", layer, "demo-mobile"], scale: 1 }), chromeScreenshot(doc, layer, 1),
  ]);
  await page.goto("about:blank");
  expect((await compare(page, whole.dataUrl, same.dataUrl, { x: 0, y: 0, width: 1280, height: 600 })).largest).toBe(0);
  expect(part).toMatchObject({ width: 400, height: 300 });
  expect(await compare(page, whole.dataUrl, part.dataUrl, region)).toMatchObject({ largest: 0 });
  expect(small).toMatchObject({ width: 640, height: 300 });
  expect(single.width).toBe(354);
  expect((await compare(page, sheet.dataUrl, sheet.dataUrl, { x: 0, y: 0, width: sheet.width, height: sheet.height })).colors).toBeGreaterThan(100);
});
