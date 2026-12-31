import { GOAT2_PALETTES } from "../src/styles/goat2Palettes.ts";
import { expect, layer, open, test } from "./support.ts";

test("an unavailable host theme subscription leaves the standalone chooser usable", async ({ page }) => {
  await page.addInitScript(() => {
    window.goat = { theme: { onChange: () => { throw new Error("Subscription unavailable"); } } };
  });
  await open(page);
  await expect(page.getByTestId("toast")).toContainText("Could not follow the host theme");
  await page.getByTestId("open-palette").click();
  await page.getByLabel("Color palette").selectOption("grove");
  await expect(page.locator("html")).toHaveAttribute("data-goat-palette", "grove");
});

test("all six standalone palettes follow both schemes, keep artboards intact and persist", async ({ page }) => {
  await open(page);
  const root = page.locator("html");
  await page.getByTestId("open-palette").click();
  const chooser = page.getByLabel("Color palette");
  await expect(chooser.locator("option")).toHaveCount(6);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const palette of GOAT2_PALETTES) {
      await chooser.selectOption(palette.id);
      await expect(root).toHaveAttribute("data-goat-palette", palette.id);
      const paints = await page.evaluate(() => {
        const samples = [".stage", ".command-field", ".tabs button[aria-selected=true]", ".palette-search"];
        return samples.map((selector, i) => {
          const style = getComputedStyle(document.querySelector(selector)!);
          return (i === 3 ? style.outlineColor : style.backgroundColor).match(/\d+/g)!.map(Number);
        });
      });
      const expected = palette[scheme].map((color) => color.slice(1).match(/../g)!.map((byte) => Number.parseInt(byte, 16)));
      expect(paints, `${palette.id} ${scheme}`).toEqual(expected);
      await expect(layer(page, "demo-hero")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    }
  }
  await page.reload();
  await expect(root).toHaveAttribute("data-goat-palette", "iris");
  await page.getByTestId("open-palette").focus();
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus-visible").first()).toHaveCSS("outline-style", "solid");
});

test("host bridge, root attribute and parent messages sync without saving host choices", async ({ page }) => {
  await page.addInitScript(() => {
    window.goat = { theme: {
      palette: "goat-chat", mode: "dark",
      onChange: (callback) => {
        const change = () => callback({ palette: "grove", mode: "light" });
        window.addEventListener("themechange", change);
        return () => window.removeEventListener("themechange", change);
      },
    } };
  });
  await open(page);
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-goat-palette", "goat-chat");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await page.evaluate(() => window.dispatchEvent(new Event("themechange")));
  await expect(root).toHaveAttribute("data-goat-palette", "grove");
  await expect(root).toHaveAttribute("data-theme", "light");
  await page.evaluate(() => { document.documentElement.dataset.goatPalette = "ocean"; });
  await expect(page.locator(".stage")).toHaveCSS("background-color", "rgb(249, 251, 254)");
  expect(await page.evaluate(() => localStorage.getItem("goat-canvas:palette"))).toBeNull();
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.src = "/";
    document.body.replaceChildren(frame);
  });
  const child = page.frameLocator("iframe").locator("html");
  await expect(child).toHaveAttribute("data-goat-palette", "goat-chat");
  await page.evaluate(() => {
    const child = document.querySelector("iframe")!.contentWindow!;
    child.postMessage({ type: "goat.theme", palette: "ember", mode: "light" }, "*");
    child.postMessage({ type: "goat.theme", palette: "invalid", mode: "invalid" }, "*");
    child.postMessage({ type: "ignored", palette: "stock" }, "*");
  });
  await expect(child).toHaveAttribute("data-goat-palette", "ember");
  await expect(child).toHaveAttribute("data-theme", "light");
});
