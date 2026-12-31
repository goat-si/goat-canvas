import { expect, layer, open, saved, stylesOf, test, tool } from "./support.ts";

const tidyItems = ["tidy-a", "tidy-b", "tidy-c"] as const;

async function selectItems(page: import("@playwright/test").Page, query: string, ids: readonly string[]) {
  const search = page.getByRole("searchbox", { name: "Search layers" });
  await search.fill(query);
  await page.locator(`[data-row="${ids[0]}"]`).click();
  for (const id of ids.slice(1)) await page.locator(`[data-row="${id}"]`).click({ modifiers: ["Control"] });
  await search.fill("");
  await page.keyboard.press("Shift+2");
}

test("auto tidy uses the dominant axis, aligns the cross axis, and undoes as one batch", async ({ page }) => {
  await open(page);
  await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node: {
    id: "tidy-group", tag: "div", name: "Tidy group", styles: { position: "absolute", left: 40, top: 40, width: 520, height: 260 }, children: tidyItems.map((id, i) => ({
      id, tag: "div", name: id.replace("tidy-", "Tidy "), styles: { position: "absolute", left: [20, 220, 110][i], top: [30, 150, 70][i], width: [100, 60, 80][i], height: 50, background: "#777" },
    })),
  } }] });
  await selectItems(page, "Tidy", tidyItems);
  const before = await Promise.all(tidyItems.map((id) => stylesOf(page, id)));
  const arrange = page.getByRole("toolbar", { name: "Arrange" });
  await arrange.getByRole("button", { name: "Auto tidy-up" }).click();
  const after = await Promise.all(tidyItems.map((id) => stylesOf(page, id)));
  expect([...after.map((style) => Number.parseFloat(style.left!))].sort((a, b) => a - b)).toEqual([20, 136, 232]);
  expect([...new Set(after.map((style) => Number.parseFloat(style.top!)))]).toHaveLength(1);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await Promise.all(tidyItems.map((id) => stylesOf(page, id)))).toEqual(before);
  await saved(page);
});

test("distributes on both axes and keeps locked selections disabled", async ({ page }) => {
  await open(page);
  await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node: {
    id: "distribution-group", tag: "div", name: "Distribution group", styles: { position: "absolute", left: 40, top: 40, width: 520, height: 260 }, children: tidyItems.map((id, i) => ({
      id: `dist-${id.slice(5)}`, tag: "div", name: `Distribution ${i + 1}`, styles: { position: "absolute", left: [20, 80, 280][i], top: [30, 150, 70][i], width: 60, height: 40, background: "#777" },
    })),
  } }] });
  const ids = ["dist-a", "dist-b", "dist-c"] as const;
  await selectItems(page, "Distribution", ids);
  const arrange = page.getByRole("toolbar", { name: "Arrange" });
  await arrange.getByRole("button", { name: "Distribute across" }).click();
  const across = await Promise.all(ids.map((id) => stylesOf(page, id)));
  expect(across.map((style) => Number.parseFloat(style.left!))).toEqual([20, 150, 280]);
  await page.keyboard.press("ControlOrMeta+z");
  await arrange.getByRole("button", { name: "Distribute down" }).click();
  const down = await Promise.all(ids.map((id) => stylesOf(page, id)));
  expect([...down.map((style) => Number.parseFloat(style.top!))].sort((a, b) => a - b)).toEqual([30, 90, 150]);
  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: "dist-b", locked: true }] });
  await expect(arrange.getByRole("button", { name: "Distribute across" })).toBeDisabled();
  await expect(arrange.getByRole("button", { name: "Distribute across" })).toHaveAttribute("title", /Locked/);
});

test("a complete flex group distributes and tidies through its parent", async ({ page }) => {
  await open(page);
  await tool(page, "patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", node: {
    id: "flex-tidy", tag: "div", name: "Flex tidy", styles: { position: "absolute", left: 40, top: 40, width: 420, height: 160, display: "flex", "flex-direction": "row" }, children: [
      { id: "flex-a", tag: "div", name: "Flex A", styles: { width: 70, height: 30 } },
      { id: "flex-b", tag: "div", name: "Flex B", styles: { width: 70, height: 50 } },
      { id: "flex-c", tag: "div", name: "Flex C", styles: { width: 70, height: 40 } },
    ],
  } }] });
  await selectItems(page, "Flex", ["flex-a", "flex-b", "flex-c"]);
  expect((await tool(page, "read_selection")).selection.map((item: { id: string }) => item.id)).toEqual(["flex-a", "flex-b", "flex-c"]);
  const arrange = page.getByRole("toolbar", { name: "Arrange" });
  await arrange.getByRole("button", { name: "Distribute across" }).click();
  expect(await stylesOf(page, "flex-tidy")).toMatchObject({ "justify-content": "space-between" });
  await page.keyboard.press("ControlOrMeta+z");
  await arrange.getByRole("button", { name: "Auto tidy-up" }).click();
  expect(await stylesOf(page, "flex-tidy")).toMatchObject({ "justify-content": "space-between", "align-items": "center" });
  expect(await layer(page, "flex-a")).toBeVisible();
});
