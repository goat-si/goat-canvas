import { readFile } from "node:fs/promises";
import { box, drag, expect, find, layer, open, saved, stylesOf, test, tool } from "./support.ts";

test("edits text in place, also inside a button, and Escape keeps the old text", async ({ page }) => {
  await open(page);
  const headline = await find(page, "Release notes, drafted");
  await layer(page, headline.id).dblclick();
  await page.keyboard.type("Ship notes people read");
  await page.keyboard.press("Enter");
  await expect(layer(page, headline.id)).toHaveText("Ship notes people read");
  const button = await find(page, "Choose Team", "button");
  await layer(page, button.id).dblclick();
  await page.keyboard.type("Start with a team");
  const pitch = await box(page.locator('[data-label-for="demo-hero"]'));
  await page.mouse.click(pitch.x - 20, pitch.y - 40);
  await expect(layer(page, button.id)).toHaveText("Start with a team");
  await layer(page, button.id).dblclick();
  await page.keyboard.type("never kept");
  await page.keyboard.press("Escape");
  await expect(layer(page, button.id)).toHaveText("Start with a team");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(layer(page, button.id)).toHaveText("Choose Team");
  await saved(page);
  await page.reload();
  await expect(layer(page, headline.id)).toHaveText("Ship notes people read");
});

test("keeps the stored spelling of text that is only shown in capitals", async ({ page }) => {
  await open(page);
  const button = await find(page, "Choose Team", "button");
  await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: button.id, styles: { "text-transform": "uppercase" } }] });
  await layer(page, button.id).dblclick();
  await page.keyboard.press("Enter");
  expect((await tool(page, "read_layers", { id: button.id })).layer.text).toBe("Choose Team");
});

test("takes a comment from pin to reply to resolved", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const button = await find(page, "Choose Team", "button");
  const at = await box(layer(page, button.id));
  await page.mouse.click(at.cx, at.cy);
  await page.getByPlaceholder("Your name").fill("Mina");
  await page.getByPlaceholder("Write a comment").fill("Is this the right word?");
  await page.keyboard.press("Enter");
  const pin = page.getByTestId("comment-pin");
  await expect(pin).toHaveCount(1);
  const place = await box(pin);
  expect(Math.abs(place.cx - at.cx)).toBeLessThan(3);
  await page.getByPlaceholder("Reply").fill("Yes, we tested it");
  await page.getByRole("button", { name: "Reply" }).click();
  const popover = page.getByRole("dialog", { name: "Comment" });
  await expect(popover.getByRole("listitem")).toHaveCount(2);
  await popover.getByRole("button", { name: "Close" }).click();
  await saved(page);
  await page.reload();
  await pin.click();
  await expect(popover).toContainText("Yes, we tested it");
  await popover.getByRole("button", { name: "Resolve" }).click();
  await expect(pin).toHaveCount(0);
  await page.getByRole("tab", { name: "Comments" }).click();
  await page.getByLabel("Show 1 resolved").check();
  await page.getByRole("button", { name: "Reopen" }).click();
  await expect(pin).toHaveCount(1);
  await pin.click();
  await page.getByRole("button", { name: "Delete comment" }).click();
  await expect(pin).toHaveCount(0);
  await page.getByTestId("toast").getByRole("button", { name: "Undo" }).click();
  await expect(pin).toHaveCount(1);
});

test("copies React + Tailwind and HTML that looks like the canvas", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  await page.getByRole("treeitem", { name: "Pricing card" }).click();
  await page.getByRole("button", { name: "Copy React + Tailwind" }).click();
  await expect(page.getByTestId("toast")).toContainText("React + Tailwind copied");
  const react = await page.evaluate(() => navigator.clipboard.readText());
  expect(react).toContain("export function PricingCard()");
  expect(react).toMatch(/className="[^"]*\bflex\b[^"]*"/);
  await page.getByRole("button", { name: "Copy HTML", exact: true }).click();
  await expect(page.getByTestId("toast").last()).toContainText("HTML copied");
  const html = await page.evaluate(() => navigator.clipboard.readText());

  const sizes = (root: string) => page.evaluate((selector) => {
    const host = document.querySelector(selector)!;
    const top = (host.shadowRoot?.querySelector(".artboard") ?? host) as HTMLElement;
    const scale = top.getBoundingClientRect().width / top.offsetWidth;
    const origin = top.getBoundingClientRect();
    return [...top.querySelectorAll("*")].map((element) => {
      const rect = element.getBoundingClientRect();
      return [element.tagName, ...[rect.x - origin.x, rect.y - origin.y, rect.width, rect.height].map((value) => Math.round(value / scale))];
    });
  }, root);
  const canvas = await sizes('[data-frame-id="demo-pricing"]');
  await page.setContent(`<!doctype html><body>${html}</body>`);
  const exported = await sizes("body > section");
  expect(exported).toHaveLength(canvas.length);
  exported.forEach((item, i) => item.slice(1).forEach((value, side) => expect(Math.abs(Number(value) - Number(canvas[i]![side + 1])), `${item[0]} ${i}`).toBeLessThanOrEqual(1)));
});

test("exports a vector SVG and PNG at 1x, 2x and 3x with the real picture in it", async ({ page }) => {
  await open(page);
  await page.getByRole("treeitem", { name: "Pricing card" }).click();
  const [vector] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Save SVG" }).click()]);
  const svg = await readFile(await vector.path(), "utf8");
  expect(svg).toContain("Choose Team");
  expect(svg).not.toMatch(/foreignObject|data-layer-id/);
  for (const [name, scale] of [["1x", 1], ["2x", 2], ["3x", 3]] as const) {
    await page.getByRole("group", { name: "PNG size" }).getByRole("button", { name }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Save PNG" }).click()]);
    expect(download.suggestedFilename()).toBe(scale === 1 ? "pricing-card.png" : `pricing-card@${scale}x.png`);
    const data = await readFile(await download.path());
    expect([data.readUInt32BE(16), data.readUInt32BE(20)]).toEqual([1280 * scale, 600 * scale]);
  }
  const button = await find(page, "Choose Team", "button");
  const shot = await tool(page, "screenshot", { id: button.id, scale: 2 });
  const colors = await page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    const seen = new Set<string>();
    for (let i = 0; i < pixels.length; i += 4) seen.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`);
    return { ink: seen.has("21,24,28"), white: seen.has("255,255,255"), count: seen.size, width: image.width };
  }, shot.dataUrl);
  expect(colors).toMatchObject({ ink: true, white: true, width: shot.width });
  expect(colors.count).toBeGreaterThan(5);
});

test("cleans pasted HTML, says what it removed, and runs or loads nothing from it", async ({ page }) => {
  await open(page);
  const hostile = `<div style="background:url(https://evil.example/a.png);padding:8px"><h3 onclick="window.pwned=1">Pasted card</h3><img src="https://evil.example/b.png" onerror="window.pwned=1"><script>window.pwned=1</script><svg viewBox="0 0 8 8"><image href="https://evil.example/c.png"/><rect width="8" height="8" fill="url(https://evil.example/d.svg#x)"/></svg></div>`;
  await page.getByRole("treeitem", { name: "Pricing card" }).click();
  await page.evaluate((text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, hostile);
  await expect(page.getByTestId("toast")).toContainText("removed for safety");
  await expect(page.locator("[data-layer-id]", { hasText: /^Pasted card$/ }).first()).toBeVisible();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
});

test("reorders, renames, hides, locks and finds layers in the list", async ({ page }) => {
  await open(page);
  const tree = page.getByRole("tree");
  const rows = async () => (await tree.getByRole("treeitem").allInnerTexts()).map((text) => text.trim());
  expect(await rows()).toEqual(["SaaS hero", "Top bar", "Pitch", "Draft preview", "Pricing card", "Mobile review"]);
  await tree.getByRole("treeitem", { name: "Pitch" }).dragTo(tree.getByRole("treeitem", { name: "Top bar" }), { targetPosition: { x: 20, y: 2 } });
  expect((await rows()).slice(0, 3)).toEqual(["SaaS hero", "Pitch", "Top bar"]);
  await tree.getByRole("treeitem", { name: "Pitch" }).click();
  await page.getByRole("button", { name: "Move down" }).click();
  expect((await rows()).slice(0, 3)).toEqual(["SaaS hero", "Top bar", "Pitch"]);
  await tree.getByRole("treeitem", { name: "Pitch" }).press("F2");
  await page.getByLabel("Layer name").fill("Intro");
  await page.keyboard.press("Enter");
  expect(await rows()).toContain("Intro");
  await tree.getByRole("treeitem", { name: "Intro" }).hover();
  await page.getByRole("button", { name: "Hide Intro" }).click();
  await expect(layer(page, (await find(page, "Release notes, drafted")).id)).toBeHidden();
  await page.getByRole("button", { name: "Show Intro" }).click();
  await page.getByRole("button", { name: "Lock Intro" }).click();
  await expect(page.getByRole("button", { name: "Unlock Intro" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("searchbox", { name: "Search layers" }).fill("languages");
  expect(await rows()).toEqual(expect.arrayContaining(["Pricing card", "Included"]));
  expect(await rows()).not.toContain("SaaS hero");
  await page.getByRole("searchbox", { name: "Search layers" }).fill("");
  await tree.getByRole("treeitem", { name: "Mobile review" }).click();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  expect((await tool(page, "read_selection")).selection[0].name).toBe("App bar");
});

test("changes a layer in the inspector and refuses a value that makes no sense", async ({ page }) => {
  await open(page);
  const button = await find(page, "Choose Team", "button");
  const at = await box(layer(page, button.id));
  await page.mouse.click(at.cx, at.cy);
  const field = (name: string) => page.getByRole("textbox", { name, exact: true });
  const commit = async (name: string, value: string) => {
    await field(name).fill(value);
    await field(name).press("Enter");
  };
  await commit("Corner radius", "20");
  await commit("Fill value", "#0b6b45");
  await commit("Padding top", "2rem");
  await page.getByLabel("Weight").selectOption("700");
  await page.getByRole("group", { name: "Align" }).getByRole("button", { name: "Right" }).click();
  await page.getByLabel("Shadow").selectOption({ label: "Medium" });
  expect(await stylesOf(page, button.id)).toMatchObject({ "border-radius": "20px", "background-color": "#0b6b45", "padding-top": "2rem", "font-weight": "700", "text-align": "right" });
  await expect(layer(page, button.id)).toHaveCSS("background-color", "rgb(11, 107, 69)");
  await field("Width").fill("banana");
  await field("Width").press("Enter");
  await expect(field("Width")).toHaveAttribute("aria-invalid", "true");
  expect((await stylesOf(page, button.id)).width).toBeUndefined();
  await field("Width").press("Escape");
  await expect(field("Line height")).toHaveAttribute("placeholder", "1.5");
  await field("Line height").press("ArrowUp");
  expect((await stylesOf(page, button.id))["line-height"]).toBe("1.55");
  await field("Font size").press("ArrowUp");
  expect((await stylesOf(page, button.id))["font-size"]).toBe("17px");
  await page.getByTestId("viewport").focus();
  await page.keyboard.press("Escape");
  await page.getByRole("group", { name: "Direction" }).getByRole("button", { name: "Row" }).click();
  await expect(layer(page, (await tool(page, "read_selection")).selection[0].id)).toHaveCSS("flex-direction", "row");
});

test("adds and deletes pages with undo, and draws boxes and text on an artboard", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Add page" }).click();
  await expect(page.getByRole("heading", { name: "This page is empty" })).toBeVisible();
  await page.getByRole("button", { name: "Mobile 390 × 844" }).click();
  const [board] = (await tool(page, "list_frames")).frames;
  await page.waitForTimeout(300);
  const at = await box(page.locator(`[data-frame-id="${board.id}"]`));
  await page.keyboard.press("r");
  await drag(page, { x: at.x + 40, y: at.y + 60 }, { x: at.x + 140, y: at.y + 120 });
  const made = (await tool(page, "read_selection")).selection[0];
  expect(made.name).toBe("Box");
  expect(await stylesOf(page, made.id)).toMatchObject({ position: "absolute" });
  await page.keyboard.press("t");
  await page.mouse.click(at.cx, at.y + 200);
  await page.keyboard.type("Hello there");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-layer-id]", { hasText: /^Hello there$/ }).last()).toBeVisible();
  await page.getByRole("listitem").filter({ hasText: "Page 2" }).hover();
  await page.getByRole("button", { name: "Delete Page 2" }).click();
  await expect(layer(page, "demo-hero")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.getByRole("button", { name: /^Page 2/ })).toBeVisible();
});
