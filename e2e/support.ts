import { expect, type Locator, type Page, test as base } from "@playwright/test";

export interface Found {
  readonly id: string;
  readonly name: string;
  readonly frameId: string;
  readonly rev: number;
}

/** Runs one of the app's own tools in the page, as an agent would. */
export const tool = <T = any>(page: Page, name: string, args: unknown = {}): Promise<T> =>
  page.evaluate(([toolName, input]) => window.__GOAT_APP_MCP__!.call(toolName as string, input), [name, args] as const) as Promise<T>;

export async function find(page: Page, query: string, tag?: string): Promise<Found> {
  const { layers } = await tool<{ layers: Found[] }>(page, "find_layers", { query, ...(tag ? { tag } : {}) });
  expect(layers.length, `layer "${query}"`).toBeGreaterThan(0);
  return layers[0]!;
}

export const layer = (page: Page, id: string): Locator => page.locator(`[data-layer-id="${id}"]`);
export const stylesOf = async (page: Page, id: string): Promise<Record<string, string>> => (await tool(page, "read_layers", { id, depth: 0 })).layer.styles;
export const frame = async (page: Page, id: string) => (await tool(page, "list_frames")).frames.find((item: { id: string }) => item.id === id);

/** Outlines and handles are placed in the next animation frame, so positions are read after two. */
export async function box(target: Locator) {
  await target.page().evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const rect = await target.boundingBox();
  if (!rect) throw new Error("The element has no box");
  return { ...rect, cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2 };
}

export async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, steps = 12): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up();
}

export const saved = (page: Page) => expect(page.getByTestId("save-status")).toHaveText("Saved");

export async function open(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("viewport")).toBeVisible();
  await expect(layer(page, "demo-hero")).toBeVisible();
  await saved(page);
}

const PORT = Number(process.env.PLAYWRIGHT_PORT || 4173);
const ALLOWED_ORIGIN = new RegExp(`^(http://127\\.0\\.0\\.1:${PORT}/|data:|blob:)`);

/** Every test fails on a console error, an uncaught exception, or a request that leaves the app's own address. */
export const test = base.extend<{ watch: void }>({
  watch: [async ({ context }, use) => {
    const problems: string[] = [];
    context.on("console", (message) => message.type() === "error" && problems.push(`console: ${message.text()}`));
    context.on("weberror", (error) => problems.push(`exception: ${error.error().message}`));
    context.on("page", (page) => {
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
    });
    context.on("request", (request) => {
      if (!ALLOWED_ORIGIN.test(request.url())) problems.push(`request: ${request.url()}`);
    });
    await use();
    expect(problems).toEqual([]);
  }, { auto: true }],
});
export { expect };
