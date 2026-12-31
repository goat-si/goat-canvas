import type { Locator, Page } from "@playwright/test";
import { box, expect, layer, open, stylesOf, test, tool } from "./support.ts";

const id = "demo-hero";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const field = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });
const set = async (page: Page, name: string, value: string) => {
  await field(page, name).fill(value);
  await field(page, name).press("Enter");
};
const select = async (page: Page, styles?: Record<string, string>) => {
  await open(page);
  if (styles) await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: id, styles }] });
  await page.getByRole("treeitem", { name: "SaaS hero", exact: true }).click();
};
const start = async (target: Locator) => {
  await target.scrollIntoViewIfNeeded();
  const { cx, cy } = await box(target);
  await target.page().mouse.move(cx, cy);
  await target.page().mouse.down();
  return { cx, cy };
};

test("keeps linked values, custom CSS and non-blur filters intact", async ({ page }) => {
  const styles = {
    "background-image": "linear-gradient(0.25turn, blue, green)",
    "border-radius": "$radius", "box-shadow": "0 0 $size", opacity: "$amount",
    filter: "contrast(1.2) blur(2px) saturate(2)", "backdrop-filter": "blur(1rem)",
  };
  await select(page, styles);
  await expect(button(page, "Set each corner")).toBeDisabled();
  await expect(field(page, "Backdrop blur")).toBeDisabled();
  await expect(field(page, "Opacity")).toHaveValue("$amount");
  await expect(field(page, "Angle")).toHaveCount(0);
  await expect(button(page, "Add a layer")).toHaveCount(0);
  await set(page, "Layer blur", "5");
  expect(await stylesOf(page, id)).toMatchObject({ ...styles, filter: "contrast(1.2) blur(5px) saturate(2)" });
  await set(page, "Layer blur", "");
  expect(await stylesOf(page, id)).toMatchObject({ ...styles, filter: "contrast(1.2) saturate(2)" });
});

test("edits linear and radial stops by keyboard, reverses positions and keeps two stops", async ({ page }) => {
  await select(page);
  await button(page, "Gradient").click();
  await set(page, "Angle", "-90");
  await button(page, "Add stop").click();
  await set(page, "Stop 2 value", "#112233");
  const stop = page.getByRole("slider", { name: "Stop 2 position" });
  await stop.press("Shift+ArrowLeft");
  await expect(stop).toHaveAttribute("aria-valuenow", "40");
  expect((await stylesOf(page, id))["background-image"]).toBe("linear-gradient(270deg, #ffffff 0%, #112233 40%, #e9ebee 100%)");
  await button(page, "Radial").click();
  await expect(field(page, "Angle")).toHaveCount(0);
  await button(page, "Reverse").click();
  await expect(layer(page, id)).toHaveCSS("background-image", /^radial-gradient\(circle, .*60%/);
  expect((await stylesOf(page, id))["background-image"]).toBe("radial-gradient(circle, #e9ebee 0%, #112233 60%, #ffffff 100%)");
  await button(page, "Remove stop 2").click();
  await expect(button(page, "Remove stop 1")).toBeDisabled();
  await button(page, "Linear").click();
  await expect(layer(page, id)).toHaveCSS("background-image", /^linear-gradient/);
});

test("dragging a stop previews, cancels on Escape and releases as one undo step", async ({ page }) => {
  const image = "radial-gradient(circle, red 0%, blue 50%, green 100%)";
  await select(page, { "background-image": image });
  const stop = page.getByRole("slider", { name: "Stop 2 position" });
  const width = (await box(page.locator(".gradient-bar"))).width;
  for (const cancel of [true, false]) {
    const { cx, cy } = await start(stop);
    await page.mouse.move(cx + width / 4, cy, { steps: 6 });
    await expect(layer(page, id)).toHaveCSS("background-image", /75%/);
    expect((await stylesOf(page, id))["background-image"]).toBe(image);
    if (cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    if (!cancel) {
      expect((await stylesOf(page, id))["background-image"]).toBe(image.replace("50%", "75%"));
      await page.keyboard.press("ControlOrMeta+z");
    }
    await expect(layer(page, id)).toHaveCSS("background-image", /50%/);
    await expect(stop).toHaveAttribute("aria-valuenow", "50");
    expect((await stylesOf(page, id))["background-image"]).toBe(image);
  }
});

test("coalesces scrub writes, restores on cancel and commits a pending move exactly once", async ({ page }) => {
  await select(page, { filter: "blur(2px)" });
  const label = page.locator(".blur-fields label").getByText("Layer blur", { exact: true });
  const target = layer(page, id);
  for (const end of ["pointercancel", "pointerup"]) {
    const { cx } = await start(label);
    // All moves occur in one task. Observe the layer before and after the next paint.
    const result = await target.evaluate(async (node, { cx, end }) => {
      const label = document.querySelector(".blur-fields label")!;
      if (!label.hasPointerCapture(1)) throw new Error("No mouse capture");
      const send = (type: string, dx: number) => label.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: cx + dx }));
      let changes = 0;
      const writes = new MutationObserver((records) => { changes += records.length; });
      writes.observe(node, { attributes: true, attributeFilter: ["style"] });
      for (const dx of [4, 7, 11]) send("pointermove", dx);
      const immediate = writes.takeRecords().length;
      const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
      await frame();
      const preview = getComputedStyle(node).filter;
      const painted = changes + writes.takeRecords().length;
      send("pointermove", 16);
      send(end, 16);
      await frame();
      await frame();
      writes.disconnect();
      return { immediate, painted, preview, final: getComputedStyle(node).filter };
    }, { cx, end });
    await page.mouse.up();
    expect(result).toEqual({ immediate: 0, painted: 1, preview: "blur(13px)", final: end === "pointerup" ? "blur(18px)" : "blur(2px)" });
    if (end === "pointerup") {
      expect((await stylesOf(page, id)).filter).toBe("blur(18px)");
      await page.keyboard.press("ControlOrMeta+z");
    }
    expect((await stylesOf(page, id)).filter).toBe("blur(2px)");
  }
});

test("selection changes and inspector unmount cancel a live scrub", async ({ page }) => {
  await select(page, { "backdrop-filter": "blur(1px)" });
  for (const next of [page.getByRole("tab", { name: "Code" }), page.getByRole("treeitem", { name: "Pitch", exact: true })]) {
    const label = page.locator(".blur-fields label").getByText("Backdrop blur", { exact: true });
    const { cx, cy } = await start(label);
    await page.mouse.move(cx + 20, cy);
    await expect(layer(page, id)).toHaveCSS("backdrop-filter", "blur(21px)");
    await next.evaluate((element) => (element as HTMLElement).click());
    await page.mouse.up();
    await expect(layer(page, id)).toHaveCSS("backdrop-filter", "blur(1px)");
    expect((await stylesOf(page, id))["backdrop-filter"]).toBe("blur(1px)");
    await page.getByRole("tab", { name: "Design" }).click();
  }
});

test("a locked layer ignores scrubbing even on the label", async ({ page }) => {
  await select(page, { filter: "blur(3px)" });
  await button(page, "Lock layer").click();
  await expect(field(page, "Layer blur")).toBeDisabled();
  const label = page.locator(".blur-fields label").getByText("Layer blur", { exact: true });
  const { cx, cy } = await start(label);
  await page.mouse.move(cx + 18, cy);
  await box(label);
  await expect(layer(page, id)).toHaveCSS("filter", "blur(3px)");
  await page.mouse.up();
  expect((await stylesOf(page, id)).filter).toBe("blur(3px)");
});

test("bulk edits preserve each layer's other corners and filters", async ({ page }) => {
  await select(page, { filter: "brightness(2)", "border-radius": "1px 3px" });
  const second = "demo-pricing";
  await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: second, styles: { filter: "contrast(0.8)", "border-radius": "5px" } }] });
  await page.getByRole("treeitem", { name: "Pricing card", exact: true }).click({ modifiers: ["Shift"] });
  await button(page, "Set each corner").click();
  await set(page, "Corner bottom right", "14");
  await set(page, "Layer blur", "2");
  expect(await stylesOf(page, id)).toMatchObject({ filter: "brightness(2) blur(2px)", "border-radius": "1px 3px 14px 3px" });
  expect(await stylesOf(page, second)).toMatchObject({ filter: "contrast(0.8) blur(2px)", "border-radius": "5px 5px 14px 5px" });
});

test("stacks independent inner and outer shadows, blurs and four corners", async ({ page }) => {
  await select(page);
  await button(page, "Add a layer").click();
  await button(page, "Add another layer").click();
  await page.getByRole("button", { name: "Inside", exact: true }).last().click();
  for (const [key, value] of Object.entries({ X: "-4", Y: "1", Blur: "6", Spread: "-2", "color value": "#123456" })) {
    await set(page, "Layer 2 " + key, value);
  }
  expect((await stylesOf(page, id))["box-shadow"]).toBe("0 4px 12px rgba(0, 0, 0, 0.12), inset -4px 1px 6px -2px #123456");
  await button(page, "Remove layer 1").click();
  await expect(layer(page, id)).toHaveCSS("box-shadow", /rgb\(18, 52, 86\) -4px 1px 6px -2px inset/);
  await set(page, "Layer blur", "3");
  await set(page, "Backdrop blur", "7");
  await expect(layer(page, id)).toHaveCSS("filter", "blur(3px)");
  await expect(layer(page, id)).toHaveCSS("backdrop-filter", "blur(7px)");
  await button(page, "Set each corner").click();
  for (const [i, corner] of ["top left", "top right", "bottom right", "bottom left"].entries()) {
    await set(page, "Corner " + corner, String(i + 1));
  }
  await expect(layer(page, id)).toHaveCSS("border-radius", "1px 2px 3px 4px");
  await button(page, "Set each corner").click();
  await set(page, "Corner radius", "10");
  await expect(layer(page, id)).toHaveCSS("border-radius", "10px");
});

test("the properties sheet keeps handles, colors and effect fields in bounds", async ({ page }) => {
  await select(page, { "background-image": "linear-gradient(red, green, blue)", "box-shadow": "0 0 4px black", "border-radius": "1px 2px 3px 4px" });
  for (const width of [390, 420]) {
    await page.setViewportSize({ width, height: 840 });
    if (width === 390) await button(page, "Show properties").click();
    for (const selector of [".gradient-track", ".stop", ".effect", ".corner-grid", ".blur-fields"]) {
      const row = page.locator(selector).first();
      await row.scrollIntoViewIfNeeded();
      await expect(row).toBeInViewport();
      const clipped = await row.evaluate((element) => [...element.querySelectorAll("input, button")].some((control) => {
        const box = control.getBoundingClientRect();
        return box.x < 0 || box.right > innerWidth || control.scrollWidth > control.clientWidth + 1;
      }));
      expect(clipped, selector + " at " + width).toBe(false);
    }
  }
});
