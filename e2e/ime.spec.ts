import type { Locator } from "@playwright/test";
import { box, expect, find, layer, open, test, tool } from "./support.ts";

// Chromium reports isComposing during conversion. Some keyboards only set 229 on the last key.
async function imeKeys(target: Locator, keys: string[]) {
  await target.evaluate((element, keys) => {
    for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const key of keys) {
        element.dispatchEvent(new KeyboardEvent("keydown", {
          key, ctrlKey: key === "k" || key === "z", bubbles: true, composed: true, cancelable: true, ...flags,
        }));
      }
    }
  }, keys);
}

test("Hangul conversion keeps the inline edit open and produces one undo step", async ({ page, context }) => {
  await open(page);
  const { id } = await find(page, "Release notes, drafted");
  const text = layer(page, id);
  const original = await text.innerText();
  await text.dblclick();
  const input = await context.newCDPSession(page);
  await input.send("Input.imeSetComposition", { text: "한그", selectionStart: 2, selectionEnd: 2 });
  await imeKeys(text, ["Enter", "Escape", "Backspace", "k", "z"]);
  await expect(text).toHaveAttribute("data-goat-editing", "");
  await input.send("Input.insertText", { text: "한글" });
  await imeKeys(text, ["Enter", "Escape", "Backspace", "k"]);
  await expect(text).toHaveAttribute("data-goat-editing", "");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(text).toHaveText("한글");
  expect((await tool(page, "read_layers", { id })).layer.text).toBe("한글");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(text).toHaveText(original);
});

test("unflagged shadow keys respect composition until focus leaves the edited layer", async ({ page }) => {
  await open(page);
  const title = layer(page, (await find(page, "Release notes, drafted")).id);
  await title.dblclick();
  await title.dispatchEvent("compositionstart", { composed: true });
  for (const key of ["Enter", "Escape"]) {
    await title.dispatchEvent("keydown", { key, composed: true });
    await expect(title).toHaveAttribute("data-goat-editing", "");
  }
  await title.blur();
  await expect(title).not.toHaveAttribute("data-goat-editing");
  await title.dblclick();
  await title.press("Enter");
  await expect(title).not.toHaveAttribute("data-goat-editing");
});

test("conversion keys cannot publish or dismiss a comment", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const at = await box(layer(page, (await find(page, "Choose Team", "button")).id));
  await page.mouse.click(at.cx, at.cy);
  const name = page.getByPlaceholder("Your name");
  const draft = page.getByPlaceholder("Write a comment");
  await name.fill("민지");
  await imeKeys(name, ["Escape", "k"]);
  await expect(name).toHaveValue("민지");
  await draft.fill("주말");
  await imeKeys(name, ["Enter"]);
  await imeKeys(draft, ["Enter", "Escape", "k"]);
  await expect(page.getByTestId("comment-pin")).toHaveCount(0);
  await expect(draft).toHaveValue("주말");
  await draft.fill("주말 행사");
  await draft.press("Enter");
  await expect(page.getByTestId("comment-pin")).toHaveCount(1);
  await expect(page.getByRole("dialog", { name: "Comment" })).toContainText("주말 행사");
});

test("IME keys leave the command, import, search and rename fields intact", async ({ page }) => {
  await open(page);
  const search = page.getByPlaceholder("Search layers");
  await search.fill("가격");
  await imeKeys(search, ["Escape", "k"]);
  await expect(search).toHaveValue("가격");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await search.press("Escape");
  await expect(search).toHaveValue("");

  const row = page.getByRole("treeitem", { name: "Pricing card" });
  await row.press("F2");
  const rename = page.getByLabel("Layer name");
  await rename.fill("가격");
  await imeKeys(rename, ["Enter", "Escape", "k", "Backspace"]);
  await expect(rename).toBeFocused();
  await rename.fill("가격표");
  await rename.press("Enter");
  await expect(page.getByRole("treeitem", { name: "가격표" })).toBeVisible();

  await page.keyboard.press("ControlOrMeta+k");
  const query = page.getByRole("combobox", { name: "Search blocks, artboards and actions" });
  await query.fill("Import HTML");
  await imeKeys(query, ["Enter", "Escape", "k"]);
  await expect(query).toBeFocused();
  await query.dispatchEvent("compositionstart");
  await query.press("Enter");
  await expect(query).toBeFocused();
  await query.dispatchEvent("compositionend");
  await query.press("Enter");
  const html = page.getByLabel("HTML code");
  await html.fill("<p>겨울</p>");
  await html.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, keyCode: 229 });
  await expect(html).toBeFocused();
  await html.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a conversion key cannot delete a selection or invoke a canvas shortcut", async ({ page }) => {
  await open(page);
  const title = layer(page, (await find(page, "Release notes, drafted")).id);
  await title.click();
  await imeKeys(page.getByTestId("viewport"), ["Backspace", "Escape", "k", "Enter"]);
  expect((await tool(page, "read_selection")).selection.map(({ id }: { id: string }) => id)).toEqual([await title.getAttribute("data-layer-id")]);
  await expect(title).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(title).not.toHaveAttribute("data-goat-editing");
});

test("page names and inspector fields preserve drafts until conversion has ended", async ({ page, context }) => {
  await open(page);
  await page.locator(".pages li > button").first().dblclick();
  const pageName = page.getByLabel("Page name");
  await pageName.fill("디자인");
  await imeKeys(pageName, ["Escape", "Enter", "k", "Backspace"]);
  await expect(pageName).toBeFocused();
  await pageName.fill("디자인 검토");
  await pageName.press("Enter");
  await expect(page.locator(".pages li > button").first()).toContainText("디자인 검토");

  const button = await find(page, "Choose Team", "button");
  await layer(page, button.id).click();
  const width = page.getByRole("textbox", { name: "Width", exact: true });
  await width.fill("128");
  await imeKeys(width, ["Enter", "ArrowUp", "Escape", "k"]);
  await expect(width).toHaveValue("128");
  expect((await tool(page, "read_layers", { id: button.id })).layer.styles.width).toBeUndefined();
  await width.press("Escape");

  const content = page.getByLabel("Text content");
  await content.fill("");
  const input = await context.newCDPSession(page);
  await input.send("Input.imeSetComposition", { text: "신처", selectionStart: 2, selectionEnd: 2 });
  await imeKeys(content, ["Enter", "Escape", "k", "Backspace"]);
  await expect(content).toBeFocused();
  await input.send("Input.insertText", { text: "신청" });
  await content.blur();
  await expect(layer(page, button.id)).toHaveText("신청");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(layer(page, button.id)).toHaveText("Choose Team");
});
