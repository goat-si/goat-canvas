import { expect, find, layer, open, test, tool } from "./support.ts";

test("shows where an agent is at work, follows the artboard, and keeps it out of locked layers", async ({ page }) => {
  await open(page);
  const halo = (id: string) => page.locator(`[data-testid="working"][data-working-for="${id}"]`);
  await tool(page, "mark_working", { nodeIds: ["demo-hero"], label: "Drawing the error state" });
  await expect(halo("demo-hero")).toHaveText("Drawing the error state");
  const near = async () => {
    const [a, b] = [await halo("demo-hero").boundingBox(), await layer(page, "demo-hero").boundingBox()];
    return Math.abs(a!.x - b!.x) + Math.abs(a!.width - b!.width);
  };
  await expect.poll(near).toBeLessThan(2);
  await page.mouse.move(700, 450);
  await page.mouse.wheel(120, 60);
  await expect.poll(near).toBeLessThan(2);

  const button = await find(page, "Choose Team", "button");
  await tool(page, "patch_layers", { ops: [{ op: "update_text", nodeId: button.id, text: "Choose this" }] });
  await expect(halo("demo-pricing")).toHaveText("Agent working");
  await tool(page, "clear_working", {});
  await expect(page.getByTestId("working")).toHaveCount(0);

  await tool(page, "patch_layers", { ops: [{ op: "toggle", nodeId: button.id, locked: true }] });
  const refused = await page.evaluate((id) => window.__GOAT_APP_MCP__!.call("patch_layers", { ops: [{ op: "delete", nodeId: id }] }).then(() => "applied", (error) => (error as { code: string }).code), button.id);
  expect(refused).toBe("layer_locked");
  await expect(layer(page, button.id)).toHaveText("Choose this");
});
