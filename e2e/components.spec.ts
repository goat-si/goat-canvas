import { expect, layer, open, realId, row, saved, test, tool } from "./support.ts";

test("creates a linked group, overrides text, fill and visibility, follows the master and detaches", async ({ page }) => {
  await open(page);
  await tool(page, "patch_layers", { ops: [
    { op: "insert", parentId: "page-1", node: {
      id: "library", name: "Library", tag: "div", styles: { width: 400, height: 320, padding: 32, background: "white" },
      children: [{ id: "invite", tag: "div", name: "Invitation", styles: { display: "flex", gap: 16, padding: 16 }, children: [
        { id: "event", name: "Event name", tag: "button", text: "Join event", styles: { background: "#334455", color: "white" } },
        { id: "date", name: "Schedule", tag: "span", text: "Saturday" },
      ] }],
    } },
    { op: "insert", parentId: "page-1", node: { id: "destination", name: "Events", tag: "section", styles: { width: 400, height: 320, background: "white" } } },
  ] });
  await page.getByRole("searchbox", { name: "Search layers" }).fill("Invitation");
  const invite = row(page, "invite");
  await invite.click();
  await page.keyboard.press("Control+Alt+k");
  await page.getByLabel("Place in", { exact: true }).selectOption(realId(page, "destination"));
  await page.getByRole("button", { name: "Create instance", exact: true }).click();
  const read = async (id: string) => (await tool(page, "read_layers", { id })).layer;
  const [instance] = (await read("destination")).children;
  const [event, date] = instance.children;
  expect(instance.instanceOf).toBe(realId(page, "invite"));
  const choose = page.getByRole("combobox", { name: "Layer", exact: true });
  await choose.selectOption(event.id);
  const content = page.getByRole("textbox", { name: "Text content", exact: true });
  await content.fill("Reserve a seat");
  await content.blur();
  const fill = page.getByRole("textbox", { name: "Fill value", exact: true });
  await fill.fill("#0b6b45");
  await fill.press("Enter");
  await choose.selectOption(date.id);
  await page.getByRole("checkbox", { name: "Visible", exact: true }).uncheck();
  await expect(layer(page, date.id)).toBeHidden();
  await page.getByRole("button", { name: "Go to master component" }).click();
  await expect(invite).toHaveAttribute("aria-selected", "true");
  await tool(page, "patch_layers", { ops: [
    { op: "update_text", nodeId: "event", text: "Buy ticket" },
    { op: "update_style", nodeId: "event", styles: { background: "#112233", padding: 12 } },
    { op: "update_text", nodeId: "date", text: "Sunday" },
  ] });
  await saved(page);
  await page.reload();
  await expect(layer(page, event.id)).toHaveText("Reserve a seat");
  await expect(layer(page, event.id)).toHaveCSS("background-color", "rgb(11, 107, 69)");
  await expect(layer(page, event.id)).toHaveCSS("padding-left", "12px");
  expect(await read(date.id)).toMatchObject({ hidden: true, text: "Sunday" });
  await page.getByRole("searchbox", { name: "Search layers" }).fill("Invitation");
  await page.locator(`[data-row="${instance.id}"]`).click();
  await page.getByRole("button", { name: "Detach instance" }).click();
  await tool(page, "patch_layers", { ops: [{ op: "update_style", nodeId: "event", styles: { padding: 22 } }] });
  expect(await read(instance.id)).not.toHaveProperty("instanceOf");
  await expect(layer(page, event.id)).toHaveCSS("padding-left", "12px");
});

test("offers components from the context menu and palette, and keeps shortcuts out of input fields", async ({ page }) => {
  await open(page);
  const hero = page.locator('[data-row="demo-hero"]');
  await hero.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Create component" }).click();
  const read = async (id: string) => (await tool(page, "read_layers", { id, depth: 0 })).layer;
  expect((await read("demo-hero")).component).toBe(true);
  await page.locator('[data-row="demo-pricing"]').click();
  const search = page.getByRole("searchbox", { name: "Search layers" });
  await search.focus();
  await page.keyboard.press("Control+Alt+k");
  expect(await read("demo-pricing")).not.toHaveProperty("component");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search blocks, artboards and actions" }).fill("Create component");
  await page.keyboard.press("Enter");
  expect((await read("demo-pricing")).component).toBe(true);
  await page.getByRole("button", { name: "Create instance", exact: true }).click();
  const [{ id }] = (await tool(page, "read_selection")).selection;
  expect((await read(id)).instanceOf).toBe("demo-pricing");
  await expect(page.getByRole("heading", { name: "Overrides" })).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(layer(page, id)).toHaveCount(0);
  await page.keyboard.press("Control+Shift+z");
  expect((await read(id)).instanceOf).toBe("demo-pricing");
});

test("a stale command cannot place a linked copy inside a newly locked destination", async ({ page }) => {
  await open(page);
  const nodeId = "demo-pricing";
  await tool(page, "create_component", { nodeId });
  await page.locator('[data-row="demo-mobile"]').click();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search blocks, artboards and actions" }).fill("Insert instance of Pricing card");
  const action = page.getByRole("option", { name: /Insert instance of Pricing card/ });
  await expect(action).toBeVisible();
  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: "demo-mobile", locked: true }] });
  const before = (await tool(page, "read_layers", { id: "demo-mobile" })).layer;
  await action.click();
  expect((await tool(page, "read_layers", { id: "demo-mobile" })).layer).toEqual(before);
});
