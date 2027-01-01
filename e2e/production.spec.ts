import { readFile } from "node:fs/promises";
import type { FrameLocator, Page } from "@playwright/test";
import { expect, layer, open, test } from "./support.ts";

const VIEWPORTS = [
  { label: "Desktop", width: 1440, height: 900, compact: false },
  { label: "GOAT Right-Dock", width: 440, height: 820, compact: true },
  { label: "Mobile", width: 390, height: 844, compact: true },
] as const;

const THEMES = ["light", "dark"] as const;

test.describe("Production multi-viewport & theme matrix", () => {
  for (const vp of VIEWPORTS) {
    for (const theme of THEMES) {
      test(`${vp.label} (${vp.width}×${vp.height}) in ${theme} mode renders cleanly with zero errors`, async ({ page }) => {
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });

        await page.emulateMedia({ colorScheme: theme });
        await page.addInitScript((mode) => {
          localStorage.setItem("goat-canvas:theme", mode);
        }, theme);
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await open(page);

        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(layer(page, "demo-hero")).toBeVisible();
        await expect(layer(page, "demo-hero")).toHaveCSS("background-color", "rgb(255, 255, 255)");
        await expect(page.getByRole("toolbar", { name: "Tools" })).toBeInViewport({ ratio: 1 });

        const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(scrollWidth).toBeLessThanOrEqual(vp.width);

        if (vp.compact) {
          await page.getByRole("button", { name: "Show layers" }).click();
          await expect(page.getByRole("tree")).toBeVisible();
          await page.getByRole("button", { name: "Show properties" }).click();
          await expect(page.getByRole("tree")).toBeHidden();
          await expect(page.getByRole("tab", { name: "Design" })).toBeVisible();
        } else {
          await expect(page.getByRole("tree")).toBeVisible();
          await expect(page.getByRole("tab", { name: "Design" })).toBeVisible();
        }

        expect(consoleErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
      });
    }
  }
});

/** Strict GOAT Level 1 CSP enforced in production host frames. */
const GOAT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src blob: data:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-forms";

const PROD_SHELL = `<!doctype html><title>GOAT Host Shell</title><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
<script>
  const cells = new Map();
  let port;
  let calls = 0;
  const waiting = new Map();
  window.host = {
    chips: [],
    registered: [],
    setLog: [],
    conflict409s: [],
    cells,
    write(key, value, source = "agent", emit = true) {
      const rev = (cells.get(key)?.rev ?? 0) + 1;
      cells.set(key, { value, rev });
      if (emit && port) port.postMessage({ type: "goat.storage.event", event: "kv_changed", key, rev, op: "set", source });
      return rev;
    },
    call(name, args) {
      const callId = ++calls;
      return new Promise((resolve) => {
        waiting.set(callId, resolve);
        port.postMessage({ type: "goat.tool.call", callId, name, args });
      });
    },
  };
  const live = (key) => cells.get(key)?.value != null;
  const storage = {
    get: ({ key }) => cells.get(key)?.value ?? null,
    getWithRev: ({ key }) => (live(key) ? { ...cells.get(key) } : null),
    set({ key, value, expectedRev, keepConflict }) {
      window.host.setLog.push({ key, expectedRev, keepConflict });
      const currentRev = live(key) ? cells.get(key).rev : 0;
      if (expectedRev !== undefined && expectedRev !== currentRev) {
        let conflictKey;
        if (keepConflict) {
          conflictKey = "conflict/" + key + "/" + (Date.now() + window.host.conflict409s.length + 1);
          cells.set(conflictKey, { value, rev: 1 });
        }
        window.host.conflict409s.push({ key, expectedRev, currentRev, keepConflict, conflictKey });
        throw { status: 409, code: "HTTP_409", message: "HTTP 409 conflict", conflictKey };
      }
      window.host.write(key, value, "self", true);
      return { rev: cells.get(key).rev };
    },
    delete({ key, expectedRev }) {
      const had = live(key);
      if (expectedRev !== undefined && expectedRev !== (had ? cells.get(key).rev : 0)) {
        throw { status: 409, code: "HTTP_409", message: "HTTP 409 conflict" };
      }
      cells.set(key, { value: null, rev: (cells.get(key)?.rev ?? 0) + 1 });
      return had;
    },
    keys: ({ prefix = "" }) => [...cells.keys()].filter((key) => live(key) && key.startsWith(prefix)),
  };
  addEventListener("message", (event) => {
    if (event.data?.type !== "goat.bridge.hello") return;
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (data.type === "goat.tool.result") return waiting.get(data.callId)(data);
      if (data.type === "goat.tool.names") return void (window.host.registered = data.names);
      try {
        const value = data.type === "goat.composer" ? void window.host.chips.push(data.args.chip) : storage[data.op](data.args);
        port.postMessage({ id: data.id, ok: true, value });
      } catch (err) {
        const payload = typeof err === "object" && err !== null ? err : { code: String(err), message: String(err) };
        port.postMessage({ id: data.id, ok: false, ...payload });
      }
    };
  });
</script><iframe id="app" sandbox="allow-scripts allow-forms" src="/__prod_app"></iframe>`;

const PROD_BRIDGE = `<script>(() => {
  const channel = new MessageChannel(), port = channel.port1, pending = new Map(), handlers = new Map();
  let seq = 0, changed = [];
  const call = (type, op, args) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    port.postMessage({ type, id, op, args });
  });
  const names = () => port.postMessage({ type: "goat.tool.names", names: [...handlers.keys()] });
  port.onmessage = async ({ data }) => {
    if (data.type === "goat.storage.event") return changed.forEach((fn) => fn(data));
    if (data.type === "goat.tool.call") {
      try { port.postMessage({ type: "goat.tool.result", callId: data.callId, ok: true, value: await handlers.get(data.name)(data.args) }); }
      catch (error) { port.postMessage({ type: "goat.tool.result", callId: data.callId, ok: false, code: error.code, message: error.message }); }
      return;
    }
    const { resolve, reject } = pending.get(data.id);
    if (data.ok) resolve(data.value);
    else reject(Object.assign(new Error(data.message || data.code || "storage_failed"), { status: data.status, code: data.code, conflictKey: data.conflictKey }));
  };
  window.goat = {
    storage: {
      get: (key) => call("goat.storage", "get", { key }),
      getWithRev: (key) => call("goat.storage", "getWithRev", { key }),
      set: (key, value, options = {}) => call("goat.storage", "set", { key, value, expectedRev: options.expectedRev, keepConflict: options.keepConflict }),
      delete: (key, options = {}) => call("goat.storage", "delete", { key, expectedRev: options.expectedRev }),
      keys: (prefix) => call("goat.storage", "keys", { prefix }),
      onChange: (fn) => { changed.push(fn); return () => (changed = changed.filter((item) => item !== fn)); },
    },
    composer: { attachChip: (chip) => call("goat.composer", "attachChip", { chip }) },
    tools: { handle: (name, fn) => { handlers.set(name, fn); names(); return () => { handlers.delete(name); names(); }; } },
  };
  parent.postMessage({ type: "goat.bridge.hello" }, "*", [channel.port2]);
})()</script>`;

async function mountProdBridge(page: Page): Promise<FrameLocator> {
  const html = await readFile("dist/index.html", "utf8");
  await page.route("**/__prod_shell", (route) => route.fulfill({ contentType: "text/html", body: PROD_SHELL }));
  await page.route("**/__prod_app", (route) => route.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": GOAT_CSP },
    body: html.replace(/<!doctype html>/i, (doctype) => doctype + PROD_BRIDGE),
  }));
  await page.goto("/__prod_shell");
  const app = page.frameLocator("#app");
  await expect(app.locator('[data-layer-id="demo-hero"]')).toBeVisible();
  await expect(app.getByTestId("save-status")).toHaveAttribute("data-storage", "goat");
  await expect(app.getByTestId("save-status")).toHaveText("Saved");
  return app;
}

const invokeTool = (page: Page, name: string, args: unknown = {}) =>
  page.evaluate(([tool, input]) => (window as any).host.call(tool, input), [name, args] as const) as Promise<any>;

test.describe("Production GOAT Bridge E2E Journey", () => {
  test("verifies expectedRev: 0 without host copies, HTTP 409 recovery for an agent and a person, onChange pulse, attachChip, and all 10 MCP tools live", async ({ page }) => {
    const app = await mountProdBridge(page);

    // 1. Verify initial bootstrap writes used expectedRev: 0 and asked for no copy
    const initialWrites = await page.evaluate(() => (window as any).host.setLog);
    const frameBootstrap = initialWrites.filter((entry: { key: string }) => entry.key.startsWith("canvas/frame/"));
    expect(frameBootstrap.length).toBe(3);
    for (const entry of frameBootstrap) {
      expect(entry.expectedRev).toBe(0);
      expect(entry.keepConflict).toBe(false);
    }

    // 2. Verify all 10 tools are registered on window.goat.tools.handle
    await expect.poll(() => page.evaluate(() => (window as any).host.registered)).toEqual([
      "list_frames",
      "read_layers",
      "find_layers",
      "patch_layers",
      "read_selection",
      "screenshot",
      "read_code",
      "comments",
      "create_component",
      "instantiate_component",
    ]);

    // 3. Tool 1: list_frames
    const framesRes = await invokeTool(page, "list_frames");
    expect(framesRes.ok).toBe(true);
    expect(framesRes.value.frames.map((f: { id: string }) => f.id)).toEqual(["demo-hero", "demo-pricing", "demo-mobile"]);

    // 4. Tool 2: read_layers (tree + html)
    const treeRes = await invokeTool(page, "read_layers", { id: "demo-pricing", format: "tree", depth: 2 });
    expect(treeRes.ok).toBe(true);
    expect(treeRes.value.layer.id).toBe("demo-pricing");
    const htmlRes = await invokeTool(page, "read_layers", { id: "demo-pricing", format: "html" });
    expect(htmlRes.ok).toBe(true);
    expect(htmlRes.value.html).toContain("Choose Team");

    // 5. Tool 3: find_layers
    const findRes = await invokeTool(page, "find_layers", { query: "Choose Team", tag: "button" });
    expect(findRes.ok).toBe(true);
    const cta = findRes.value.layers[0];
    expect(cta.frameId).toBe("demo-pricing");

    // 6. Tool 4: patch_layers (validates createdIds, dropped, summary, pulse, and stale expectedRev conflict)
    const patchRes = await invokeTool(page, "patch_layers", {
      expectedRev: cta.rev,
      label: "Upgrade CTA",
      ops: [
        { op: "update_text", nodeId: cta.id, text: "Start Pro Plan" },
        { op: "insert", parentId: "demo-pricing", node: { html: '<p onclick="bad()">No credit card<script>1</script></p>' } },
      ],
    });
    expect(patchRes.ok).toBe(true);
    expect(patchRes.value.applied).toBe(2);
    expect(patchRes.value.createdIds).toHaveLength(1);
    expect(patchRes.value.createdIds).toEqual(patchRes.value.created);
    expect(patchRes.value.dropped.length).toBeGreaterThanOrEqual(2);
    expect(patchRes.value.summary).toContain("Applied 2 ops");
    await expect(app.locator(`[data-layer-id="${cta.id}"]`)).toHaveText("Start Pro Plan");
    await expect(app.locator(`[data-testid="pulse"][data-pulse-for="${cta.id}"]`)).toBeVisible();
    await expect(app.getByTestId("save-status")).toHaveText("Saved");

    const staleRes = await invokeTool(page, "patch_layers", {
      expectedRev: cta.rev,
      ops: [{ op: "delete", nodeId: cta.id }],
    });
    expect(staleRes).toMatchObject({ ok: false, code: "conflict" });

    // 7. Select CTA -> Tool 5: read_selection + window.goat.composer.attachChip
    await app.locator(`[data-layer-id="${cta.id}"]`).click();
    const selRes = await invokeTool(page, "read_selection");
    expect(selRes.ok).toBe(true);
    expect(selRes.value.live).toBe(true);
    expect(selRes.value.selection[0]).toMatchObject({ id: cta.id, kind: "layer", text: "Start Pro Plan" });

    await app.getByRole("button", { name: "Send to GOAT Chat" }).first().click();
    await expect(app.getByTestId("toast")).toContainText("added to your message");
    const chips = await page.evaluate(() => (window as any).host.chips);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({ appId: "goat-canvas", kind: "layer", id: cta.id });

    // 8. Tool 6: screenshot at 1x, 2x, and 3x scale
    for (const scale of [1, 2, 3] as const) {
      const shot = await invokeTool(page, "screenshot", { id: "demo-mobile", scale });
      expect(shot.ok).toBe(true);
      expect(shot.value).toMatchObject({
        id: "demo-mobile",
        scale,
        mimeType: "image/png",
        width: 390 * scale,
        height: 844 * scale,
      });
      expect(shot.value.dataUrl).toMatch(/^data:image\/png;base64,/);
    }

    // 9. Tool 7: read_code (react + html)
    const reactRes = await invokeTool(page, "read_code", { id: "demo-pricing", format: "react" });
    expect(reactRes.ok).toBe(true);
    expect(reactRes.value.code).toContain("export function PricingCard()");
    expect(reactRes.value.code).toContain("Start Pro Plan");

    const codeHtmlRes = await invokeTool(page, "read_code", { id: cta.id, format: "html" });
    expect(codeHtmlRes.ok).toBe(true);
    expect(codeHtmlRes.value.code).toContain("Start Pro Plan");

    // 10. Tool 8: comments (add -> reply -> list -> resolve -> reopen)
    const added = await invokeTool(page, "comments", { action: "add", id: cta.id, body: "Confirm button contrast", author: "Reviewer" });
    expect(added.ok).toBe(true);
    const commentId = added.value.comment.id;
    const replied = await invokeTool(page, "comments", { action: "reply", commentId, body: "Passes WCAG AA", author: "Designer" });
    expect(replied.ok).toBe(true);
    expect(replied.value.comment.messages).toHaveLength(2);
    const resolved = await invokeTool(page, "comments", { action: "resolve", commentId });
    expect(resolved.ok).toBe(true);
    expect(resolved.value.comment.resolved).toBe(true);
    const listOpen = await invokeTool(page, "comments", { action: "list" });
    expect(listOpen.value.comments).toEqual([]);
    const reopened = await invokeTool(page, "comments", { action: "reopen", commentId });
    expect(reopened.value.comment.resolved).toBe(false);

    // 11. Remote onChange live patch pulse (wait for earlier patch pulses to finish so we prove onChange triggers a fresh pulse)
    await expect(app.getByTestId("pulse")).toHaveCount(0, { timeout: 5000 });
    await page.evaluate(() => {
      const { cells, write } = (window as any).host;
      const key = "canvas/frame/demo-pricing";
      write(key, cells.get(key).value.replace("Start Pro Plan", "Remote Live Pulse"), "agent", true);
    });
    const pulsedBtn = app.locator(`[data-layer-id="${cta.id}"]`);
    await expect(pulsedBtn).toHaveText("Remote Live Pulse");
    await expect(app.locator(`[data-testid="pulse"][data-pulse-for="${cta.id}"]`)).toBeVisible();

    // 12. Advance the host silently (emit = false), so that the next save collides with HTTP 409.
    const advance = (from: string, to: string) => page.evaluate(([was, next]) => {
      const { cells, write } = (window as any).host;
      const key = "canvas/frame/demo-pricing";
      write(key, cells.get(key).value.replace(was, next), "agent", false);
    }, [from, to] as const);
    const copies = () => page.evaluate(() => [...(window as any).host.cells].filter(([key, cell]) => key.startsWith("conflict/canvas/frame/demo-pricing/") && cell.value !== null).map(([key]) => key));
    await advance("Remote Live Pulse", "Host Winner 409");
    const latestFrames = await invokeTool(page, "list_frames");
    const currentPricingRev = latestFrames.value.frames.find((f: { id: string }) => f.id === "demo-pricing").rev;
    // An agent hears of the conflict. Its edit is stored nowhere, so there is no copy to clean up.
    expect(await invokeTool(page, "patch_layers", {
      expectedRev: currentPricingRev,
      ops: [{ op: "update_text", nodeId: cta.id, text: "Local Loser 409" }],
    })).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("currentRev") });
    await expect(app.locator(`[data-layer-id="${cta.id}"]`)).toHaveText("Host Winner 409");
    expect(await copies()).toEqual([]);

    // A person's text goes on top of the newer one, without a copy. Undo leads back to the other text.
    // The comment pin of step 10 lies on the middle of the button.
    const refusals = () => page.evaluate(() => (window as any).host.conflict409s as { key: string; keepConflict: boolean }[]);
    const button = app.locator(`[data-layer-id="${cta.id}"]`);
    const type = async (text: string, meanwhile: () => Promise<unknown>) => {
      await button.dblclick({ position: { x: 8, y: 8 } });
      await button.fill(text);
      await meanwhile();
      const before = (await refusals()).length;
      await button.press("Enter");
      await expect.poll(async () => (await refusals()).length, "the person's own save is refused").toBeGreaterThan(before);
      for (const refused of await refusals()) expect(refused).toMatchObject({ key: "canvas/frame/demo-pricing", keepConflict: false });
    };
    await type("Person on top", () => advance("Host Winner 409", "Host Winner again"));
    await expect(app.getByTestId("save-status")).toHaveText("Saved");
    await expect(button).toHaveText("Person on top");
    expect(await copies()).toEqual([]);
    await button.press("ControlOrMeta+z");
    await expect(button).toHaveText("Host Winner again");
    await expect(app.getByTestId("save-status")).toHaveText("Saved");

    // If the layer is gone, the person's version becomes one copy, with one-click restore.
    await type("Local Loser 409", () => page.evaluate((id) => {
      const { cells, write } = (window as any).host;
      const key = "canvas/frame/demo-pricing";
      const record = JSON.parse(cells.get(key).value);
      write(key, JSON.stringify({ ...record, nodes: record.nodes.filter((node: { id: string }) => node.id !== id) }), "agent", false);
    }, cta.id));
    await expect(app.getByTestId("conflict")).toBeVisible({ timeout: 5000 });
    expect(await copies()).toHaveLength(1);

    // Remote winner is adopted in place, and one-click restore places local version next to it.
    await expect(button).toHaveCount(0);
    await app.getByRole("button", { name: "Put mine next to it" }).click();
    await expect(app.locator(".artboard-label", { hasText: "Pricing card (your version)" })).toBeVisible();
    await expect(app.locator("[data-layer-id]", { hasText: /^Local Loser 409$/ })).toBeVisible();
    await expect(app.getByTestId("save-status")).toHaveText("Saved");
    await expect.poll(copies).toEqual([]);
  });
});
