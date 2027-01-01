import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "@playwright/test";
import { exportPrototypeHtml } from "../src/core/prototypeExport.ts";
import { apply, sampleDoc } from "../tests/helpers.ts";
import { box, expect, find, open, saved, test, tool } from "./support.ts";

test("Present keeps hotspots aligned in Fit and scrollable 100%, with persistent IME-safe hints", async ({ page }) => {
  await open(page);
  const link = await find(page, "Connect a repository", "button");
  await tool(page, "patch_layers", { ops: [{ op: "set_link", nodeId: link.id, linkToArtboardId: "demo-pricing", transition: "slide" }] });
  await page.setViewportSize({ width: 390, height: 620 });
  await page.getByTestId("canvas-menu").click();
  await page.getByTestId("menu-present").click();
  const dialog = page.getByRole("dialog", { name: "Present preview" });
  const stage = dialog.locator(".present-stage");
  const board = dialog.locator(".artboard-host");
  const hotspot = dialog.getByTestId("preview-hotspot-" + link.id);
  const hints = dialog.getByRole("button", { name: "Hotspot hints" });
  await expect(board).toBeInViewport({ ratio: 0.999 });
  await expect(hints).toHaveAttribute("aria-pressed", "false");
  await hints.dispatchEvent("keydown", { key: "h", isComposing: true });
  await hints.dispatchEvent("keydown", { key: "h", keyCode: 229 });
  await expect(hints).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("h");
  await expect(hints).toHaveAttribute("aria-pressed", "true");
  await expect(hotspot).not.toHaveCSS("box-shadow", "none");
  await dialog.getByRole("button", { name: "100%" }).click();
  expect((await box(board)).width).toBeCloseTo(1280);
  expect((await box(board)).x).toBeGreaterThanOrEqual(0);
  await stage.evaluate((el) => el.scrollTo(el.scrollWidth, el.scrollHeight));
  const end = await box(board);
  expect(end.x + end.width).toBeLessThanOrEqual(390);
  expect(end.y + end.height).toBeLessThanOrEqual(620);
  await hotspot.scrollIntoViewIfNeeded();
  const art = await box(dialog.locator('[data-layer-id="' + link.id + '"]'));
  const target = await box(hotspot);
  expect(target.cx).toBeCloseTo(art.cx, 0);
  expect(target.cy).toBeCloseTo(art.cy, 0);
  await page.setViewportSize({ width: 420, height: 820 });
  await dialog.getByRole("button", { name: "Fit", exact: true }).click();
  await expect(board).toBeInViewport({ ratio: 0.999 });
  expect(await dialog.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(420);
  await hotspot.click();
  await expect(stage).toHaveAttribute("data-transition", "slide");
  await expect(hints).toHaveAttribute("aria-pressed", "true");
  await hints.click();
  await expect(hints).toHaveAttribute("aria-pressed", "false");
});

test("live links can cross pages and arrows then follow the destination page", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Add page" }).click();
  const second = (await tool(page, "list_frames")).pages.find((p: { open: boolean }) => p.open);
  await tool(page, "patch_layers", { ops: [
    { op: "insert", parentId: second.id, node: { id: "other", name: "Other page", tag: "section" } },
    { op: "insert", parentId: second.id, node: { id: "further", name: "Further", tag: "section" } },
    { op: "set_link", nodeId: "demo-hero", linkToArtboardId: "other", transition: "fade" },
  ] });
  await saved(page);
  await page.getByRole("button", { name: /^Page 1/ }).click();
  await page.getByRole("button", { name: "Present", exact: true }).click();
  await page.getByTestId("preview-hotspot-demo-hero").click();
  await expect(page.locator(".present-title")).toContainText("Other page");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".present-title")).toContainText("Further");
});

// Use a separate offline context because the editor fixture permits only the app's own origin.
async function openOffline(browser: Browser, file: string, verify: (page: Page) => Promise<void>) {
  const url = pathToFileURL(file).href;
  const context = await browser.newContext({ offline: true, viewport: { width: 390, height: 820 } });
  const problems: string[] = [];
  context.on("request", request => {
    if (request.url() !== url && !request.url().startsWith("data:image/")) problems.push(request.url());
  });
  context.on("weberror", error => problems.push(error.error().message));
  context.on("console", message => { if (message.type() === "error") problems.push(message.text()); });
  try {
    const offline = await context.newPage();
    await offline.goto(url);
    await verify(offline);
    expect(offline.url()).toBe(url);
    expect(context.pages()).toHaveLength(1);
    expect(await offline.evaluate(() => Object.hasOwn(window, "artRan"))).toBe(false);
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
}

test("downloaded HTML keeps artwork inert and follows only visible links on the current page offline", async ({ page, browser }, info) => {
  await open(page);
  const toPricing = await find(page, "Connect a repository", "button");
  const choose = await find(page, "Choose Team", "button");
  const hidden = await find(page, "Sign in", "a");
  const external = await find(page, "Docs link", "a");
  await page.getByRole("button", { name: "Add page" }).click();
  const second = (await tool(page, "list_frames")).pages.find((p: { open: boolean }) => p.open);
  const text = '</script><script>window.artRan=1</script><img src="https://example.invalid" onerror="window.artRan=1">';
  const src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  await tool(page, "patch_layers", { ops: [
    { op: "insert", parentId: second.id, node: { id: "elsewhere", name: "Excluded page", tag: "section" } },
    { op: "update_attrs", nodeId: external.id, attrs: { href: "https://example.invalid", "data-target": "1", "data-link-hotspot": "", id: "stage", title: text } },
    { op: "insert", parentId: "demo-hero", node: { tag: "p", text, styles: { position: "absolute", bottom: 0 } } },
    { op: "insert", parentId: "demo-hero", node: { tag: "img", attrs: { src }, styles: { width: 1, height: 1 } } },
    { op: "set_link", nodeId: external.id, linkToArtboardId: "elsewhere" },
    { op: "set_link", nodeId: hidden.id, linkToArtboardId: "demo-mobile" },
    { op: "toggle", nodeId: hidden.id, hidden: true },
    { op: "set_link", nodeId: toPricing.id, linkToArtboardId: "demo-pricing", transition: "fade" },
    { op: "set_link", nodeId: choose.id, linkToArtboardId: "demo-mobile", transition: "slide" },
    { op: "set_link", nodeId: "demo-mobile", linkToArtboardId: "demo-hero", transition: "instant" },
  ] });
  await saved(page);
  await page.getByRole("button", { name: /^Page 1/ }).click();
  await page.getByRole("treeitem", { name: "SaaS hero", exact: true }).click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export Interactive Prototype (.html)" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("prototype.html");
  const file = info.outputPath("prototype.html");
  await download.saveAs(file);
  expect(await readFile(file, "utf8")).not.toContain("Excluded page");
  await openOffline(browser, file, async offline => {
    const board = offline.locator(".board");
    const link = offline.locator(".hotspot");
    await expect(offline.locator("#count")).toHaveText("1 / 3");
    await expect(board).toBeInViewport({ ratio: 0.999 });
    await expect(offline.locator(".art")).toHaveAttribute("inert", "");
    await expect(offline.locator(".art")).toContainText(text);
    await expect(offline.locator(".art a").filter({ hasText: "Docs" })).toHaveAttribute("title", text);
    await expect(offline.locator(".art [href], .art [data-target], .art [data-link-hotspot], .art script, .art [onerror]")).toHaveCount(0);
    expect(await offline.locator(".art img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    await expect(link).toHaveCount(1);
    await offline.keyboard.press("h");
    await expect(link).not.toHaveCSS("box-shadow", "none");
    await offline.setViewportSize({ width: 1050, height: 680 });
    const rendered = await box(offline.locator(".art button").filter({ hasText: "Connect a repository" }));
    await offline.mouse.click(rendered.cx, rendered.cy);
    await expect(board).toHaveAttribute("data-transition", "fade");
    await expect(offline.locator("#name")).toHaveText("Pricing card");
    await link.click();
    await expect(board).toHaveAttribute("data-transition", "slide");
    await expect(offline.locator("#name")).toHaveText("Mobile review");
    await link.click();
    await expect(board).toHaveAttribute("data-transition", "instant");
    await expect(offline.locator("#name")).toHaveText("SaaS hero");
    await offline.keyboard.press("ArrowLeft");
    await expect(offline.locator("#name")).toHaveText("Mobile review");
    await offline.keyboard.press("ArrowRight");
    await expect(offline.locator("#name")).toHaveText("SaaS hero");
  });
});

test("the Korean prototype keeps authored names, theme colors and effects when viewed offline", async ({ browser }, info) => {
  const doc = apply({ ...sampleDoc(), tokens: { "color-ink": "#114433" } }, [
    { op: "update_style", nodeId: "title", styles: {
      color: "$color-ink", "background-image": "radial-gradient(circle, white 0%, #ccffdd 60%, white 100%)",
      "border-radius": "5px 9px 12px 0", "box-shadow": "0 4px 10px #0001, 0 1px 3px #0002", "backdrop-filter": "blur(3px)",
    } },
    { op: "set_link", nodeId: "title", linkToArtboardId: "side" },
  ]);
  const file = info.outputPath("ko.html");
  await writeFile(file, exportPrototypeHtml(doc, "page-1", "ko"));
  await openOffline(browser, file, async offline => {
    await offline.emulateMedia({ colorScheme: "dark" });
    await expect(offline.locator("html")).toHaveAttribute("lang", "ko");
    await expect(offline.getByRole("button", { name: "링크 표시" })).toHaveCSS("font-weight", "600");
    await expect(offline.locator("#name")).toHaveText("Hero");
    const title = offline.locator(".art h1");
    await expect(title).toHaveCSS("color", "rgb(17, 68, 51)");
    await expect(title).toHaveCSS("background-image", /radial-gradient.*60%/);
    await expect(title).toHaveCSS("border-top-right-radius", "9px");
    await expect(title).toHaveCSS("backdrop-filter", "blur(3px)");
    await expect(title).toHaveCSS("box-shadow", /4px 10px.*1px 3px/);
    await offline.getByRole("button", { name: "Side 열기" }).click();
    await expect(offline.locator("#name")).toHaveText("Side");
  });
});

test("a stale sync destination and invisible sources create no offline controls or requests", async ({ browser }, info) => {
  const doc = apply(sampleDoc(), [{ op: "insert", parentId: "hero", node: {
    tag: "svg", attrs: { width: 100, height: 100 }, children: [
      { tag: "defs", children: [{ tag: "rect", attrs: { id: "shape", width: 50, height: 40 } }] },
      { tag: "use", attrs: { href: "#shape" } },
    ],
  } }]);
  const file = info.outputPath("stale.html");
  await writeFile(file, exportPrototypeHtml({ ...doc, nodes: {
    ...doc.nodes,
    title: { ...doc.nodes.title!, linkToArtboardId: "deleted", attrs: { onclick: "window.artRan=1", "data-target": "1" } },
    row: { ...doc.nodes.row!, styles: { opacity: "0" } },
    a: { ...doc.nodes.a!, linkToArtboardId: "side" },
    b: { ...doc.nodes.b!, tag: "img", attrs: { src: "https://example.invalid", onerror: "window.artRan=1" } },
  } }, "page-1"));
  await openOffline(browser, file, async offline => {
    await expect(offline.locator("#name")).toHaveText("Hero");
    await expect(offline.locator(".art use")).toHaveAttribute("href", "#p0-shape");
    expect(await offline.locator(".art use").evaluate((el: SVGUseElement) => el.getBBox().width)).toBe(50);
    await expect(offline.locator(".art [onclick], .art [onerror], .art [src], .hotspot")).toHaveCount(0);
    await offline.getByRole("button", { name: "Next artboard" }).click();
    await expect(offline.locator("#name")).toHaveText("Side");
  });
});

test("an invisible flex sibling leaves its space but no content or link in the download", async ({ page, browser }, info) => {
  await open(page);
  const first = await find(page, "Connect a repository", "button");
  const second = await find(page, "See a sample draft", "button");
  await tool(page, "patch_layers", { ops: [
    { op: "update_style", nodeId: first.id, styles: { opacity: "calc(1 - 1)", width: 220 } },
    { op: "set_link", nodeId: first.id, linkToArtboardId: "demo-mobile" },
    { op: "set_link", nodeId: second.id, linkToArtboardId: "demo-pricing" },
  ] });
  await saved(page);
  await page.getByRole("button", { name: "Present", exact: true }).click();
  const live = await box(page.locator(".preview-frame-shell"));
  const linked = await box(page.getByTestId("preview-hotspot-" + second.id));
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("dialog").getByRole("button", { name: "Export Interactive Prototype (.html)" }).click(),
  ]);
  const file = info.outputPath("layout.html");
  await download.saveAs(file);
  expect((await readFile(file, "utf8")).includes("Connect a repository")).toBe(false);
  await openOffline(browser, file, async offline => {
    await expect(offline.locator(".hotspot")).toHaveCount(1);
    const board = await box(offline.locator(".board"));
    const next = await box(offline.locator(".hotspot"));
    expect((next.x - board.x) / board.width).toBeCloseTo((linked.x - live.x) / live.width, 3);
    expect((next.y - board.y) / board.height).toBeCloseTo((linked.y - live.y) / live.height, 3);
  });
});
