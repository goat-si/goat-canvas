import { readFile } from "node:fs/promises";
import type { FrameLocator, Page } from "@playwright/test";
import { TOOLS } from "../src/mcp/schemas.ts";
import { expect, test } from "./support.ts";

/** The policy a GOAT app frame runs under. */
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src blob: data:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-forms";

/** A stand-in for GOAT's side of contract 2: revisioned storage, chips and the live tool relay over one MessageChannel. */
const SHELL = `<!doctype html><title>Shell</title><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
<script>
  const cells = new Map(JSON.parse(localStorage.getItem("cells") ?? "[]")); let port; let calls = 0; const waiting = new Map();
  window.host = {
    chips: [], tools: () => window.host.registered, registered: [], cells,
    write(key, value, source = "agent") {
      const rev = (cells.get(key)?.rev ?? 0) + 1;
      cells.set(key, { value, rev });
      // A host keeps what it has stored, also when its own window is loaded again.
      localStorage.setItem("cells", JSON.stringify([...cells]));
      port.postMessage({ type: "goat.storage.event", event: "kv_changed", key, rev, op: "set", source });
    },
    call(name, args) {
      const callId = ++calls;
      return new Promise((resolve) => { waiting.set(callId, resolve); port.postMessage({ type: "goat.tool.call", callId, name, args }); });
    },
  };
  const live = (key) => cells.get(key)?.value != null;
  const storage = {
    get: ({ key }) => cells.get(key)?.value ?? null,
    getWithRev: ({ key }) => (live(key) ? { ...cells.get(key) } : null),
    set({ key, value, expectedRev }) {
      if (expectedRev !== undefined && expectedRev !== (live(key) ? cells.get(key).rev : 0)) throw "conflict";
      window.host.write(key, value, "self");
      return { rev: cells.get(key).rev };
    },
    delete({ key, expectedRev }) {
      const had = live(key);
      if (expectedRev !== undefined && expectedRev !== (had ? cells.get(key).rev : 0)) throw "conflict";
      cells.set(key, { value: null, rev: (cells.get(key)?.rev ?? 0) + 1 });
      return had;
    },
    keys: ({ prefix = "" }) => [...cells.keys()].filter((key) => live(key) && key.startsWith(prefix)),
  };
  addEventListener("message", (event) => {
    if (event.data?.type !== "goat.bridge.hello") return;
    port = event.ports[0];
    port.onmessage = async ({ data }) => {
      if (data.type === "goat.tool.result") return waiting.get(data.callId)(data);
      if (data.type === "goat.tool.names") return void (window.host.registered = data.names);
      try {
        const value = data.type === "goat.composer" ? void window.host.chips.push(data.args.chip) : storage[data.op](data.args);
        if (data.op === "set" && window.answerAfter) await new Promise((resolve) => setTimeout(resolve, window.answerAfter));
        port.postMessage({ id: data.id, ok: true, value });
      } catch (code) { port.postMessage({ id: data.id, ok: false, code }); }
    };
  });
</script><iframe id="app" sandbox="allow-scripts allow-forms" src="/__app"></iframe>`;

const BRIDGE = `<script>(() => {
  const channel = new MessageChannel(), port = channel.port1, pending = new Map(), handlers = new Map(); let seq = 0, changed = [];
  const call = (type, op, args) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); port.postMessage({ type, id, op, args }); });
  const names = () => port.postMessage({ type: "goat.tool.names", names: [...handlers.keys()] });
  port.onmessage = async ({ data }) => {
    if (data.type === "goat.storage.event") return changed.forEach((fn) => fn(data));
    if (data.type === "goat.tool.call") {
      try { port.postMessage({ type: "goat.tool.result", callId: data.callId, ok: true, value: await handlers.get(data.name)(data.args) }); }
      catch (error) { port.postMessage({ type: "goat.tool.result", callId: data.callId, ok: false, code: error.code, message: error.message }); }
      return;
    }
    const { resolve, reject } = pending.get(data.id);
    data.ok ? resolve(data.value) : reject(new Error(data.code));
  };
  window.goat = {
    storage: {
      get: (key) => call("goat.storage", "get", { key }), getWithRev: (key) => call("goat.storage", "getWithRev", { key }),
      set: (key, value, options = {}) => call("goat.storage", "set", { key, value, expectedRev: options.expectedRev }), delete: (key, options = {}) => call("goat.storage", "delete", { key, expectedRev: options.expectedRev }),
      keys: (prefix) => call("goat.storage", "keys", { prefix }), onChange: (fn) => { changed.push(fn); return () => (changed = changed.filter((item) => item !== fn)); },
    },
    composer: { attachChip: (chip) => call("goat.composer", "attachChip", { chip }) },
    tools: { handle: (name, fn) => { handlers.set(name, fn); names(); return () => { handlers.delete(name); names(); }; } },
  };
  parent.postMessage({ type: "goat.bridge.hello" }, "*", [channel.port2]);
})()</script>`;

async function embed(page: Page, bridge: string): Promise<FrameLocator> {
  const html = await readFile("dist/index.html", "utf8");
  await page.route("**/__shell", (route) => route.fulfill({ contentType: "text/html", body: SHELL }));
  await page.route("**/__app", (route) => route.fulfill({ contentType: "text/html", headers: { "content-security-policy": CSP }, body: html.replace(/<!doctype html>/i, (doctype) => doctype + bridge) }));
  await page.goto("/__shell");
  const app = page.frameLocator("#app");
  await expect(app.locator('[data-layer-id="demo-hero"]')).toBeVisible();
  return app;
}
const call = (page: Page, name: string, args: unknown = {}) => page.evaluate(([tool, input]) => (window as any).host.call(tool, input), [name, args] as const) as Promise<any>;

test("runs in GOAT's sandbox: an agent's patch shows at once, pulses and is stored", async ({ page }) => {
  const app = await embed(page, BRIDGE);
  await expect(app.getByTestId("save-status")).toHaveAttribute("data-storage", "goat");
  await expect(app.getByTestId("save-status")).toHaveText("Saved");
  await expect.poll(() => page.evaluate(() => (window as any).host.registered)).toEqual(TOOLS.map((tool) => tool.name));
  const { value: found } = await call(page, "find_layers", { query: "Choose Team", tag: "button" });
  const { id, rev } = found.layers[0];
  const result = await call(page, "patch_layers", { expectedRev: rev, ops: [{ op: "update_text", nodeId: id, text: "Agent was here" }, { op: "update_style", nodeId: id, styles: { background: "#0b6b45" } }] });
  expect(result).toMatchObject({ ok: true, value: { applied: 2, dropped: [], changed: [id] } });
  await expect(app.locator(`[data-layer-id="${id}"]`)).toHaveText("Agent was here");
  await expect(app.getByTestId("pulse")).toHaveAttribute("data-pulse-for", id);
  await expect.poll(() => page.evaluate(() => (window as any).host.cells.get("canvas/frame/demo-pricing").value)).toContain("Agent was here");
  expect(await call(page, "patch_layers", { expectedRev: rev, ops: [{ op: "delete", nodeId: id }] })).toMatchObject({
    ok: false,
    code: "conflict",
    message: expect.stringContaining('"currentRev"'),
  });
  const fonts = await call(page, "list_fonts", { familyNames: ["sans-serif", "Definitely Missing Font 123"] });
  expect(fonts).toMatchObject({ ok: true, value: { missing: ["Definitely Missing Font 123"] } });
  const measured = await call(page, "measure_layers", { ids: [id] });
  expect(measured.ok).toBe(true);
  expect(measured.value.measured).toBe(true);
  expect(measured.value.nodes[0].bounds.width).toBeGreaterThan(0);
  // Hide parent and verify descendant reports bounds: null instead of stale off-screen coordinates.
  const parentId = measured.value.nodes[0].parentId as string;
  await call(page, "patch_layers", { ops: [{ op: "toggle", nodeId: parentId, hidden: true }] });
  const hiddenMeasured = await call(page, "measure_layers", { ids: [id] });
  expect(hiddenMeasured.value.nodes[0].bounds).toBeNull();
  await call(page, "patch_layers", { ops: [{ op: "toggle", nodeId: parentId, hidden: false }] });
  const shot = await call(page, "screenshot", { id: "demo-pricing" });
  expect(shot.value).toMatchObject({ width: 1280, height: 600, mimeType: "image/png" });
});

for (const wait of [0, 400]) {
  test(`finishes the first save if the window is loaded again ${wait} ms after the very first opening`, async ({ page }) => {
    // The window is gone before the storage has answered the first write.
    await page.addInitScript(() => void ((window as any).answerAfter = 1000));
    const app = await embed(page, BRIDGE);
    await page.waitForTimeout(wait);
    await page.reload();
    await page.evaluate(() => void ((window as any).answerAfter = 0));
    const stored = () => page.evaluate(() => [...(window as any).host.cells].filter(([, { value }]) => value !== null).map(([key]) => key).sort());
    for (const id of ["demo-hero", "demo-pricing", "demo-mobile"]) await expect(app.locator(`[data-layer-id="${id}"]`)).toBeVisible();
    await expect.poll(stored).toEqual(["canvas/frame/demo-hero", "canvas/frame/demo-mobile", "canvas/frame/demo-pricing", "canvas/index"]);
    await expect(app.getByTestId("save-status")).toHaveText("Saved");
    await expect(app.getByTestId("conflict")).toHaveCount(0);
    await call(page, "patch_layers", { ops: ["demo-hero", "demo-pricing", "demo-mobile"].map((nodeId) => ({ op: "delete", nodeId })) });
    await expect.poll(stored).toEqual(["canvas/index"]);
    await page.reload();
    await expect(app.getByText("This page has no artboards yet")).toBeVisible();
  });
}

test("takes a change that arrives through storage.onChange and points it out", async ({ page }) => {
  const app = await embed(page, BRIDGE);
  await expect(app.getByTestId("save-status")).toHaveText("Saved");
  await page.evaluate(() => {
    const { cells, write } = (window as any).host;
    const key = "canvas/frame/demo-pricing";
    write(key, cells.get(key).value.replace("Choose Team", "Changed elsewhere"));
  });
  const button = app.locator("[data-layer-id]", { hasText: /^Changed elsewhere$/ });
  await expect(button).toBeVisible();
  await expect(app.getByTestId("pulse")).toHaveAttribute("data-pulse-for", (await button.getAttribute("data-layer-id"))!);
  await expect(app.getByTestId("conflict")).toHaveCount(0);
});

async function hostTokens(page: Page, tokens: Record<string, string>) {
  await page.evaluate((tokens) => {
    const { cells, write } = (window as Window & {
      host?: { cells: Map<string, { value: string }>; write(key: string, value: string): void };
    }).host!;
    const key = "canvas/index";
    const index = JSON.parse(cells.get(key)!.value);
    write(key, JSON.stringify({ ...index, tokens }));
  }, tokens);
}

test("bound fill and gradient swatches follow a host token edit without unlinking the layer", async ({ page }) => {
  const app = await embed(page, BRIDGE);
  await expect(app.getByTestId("save-status")).toHaveText("Saved");
  const setBrand = (value: string) => hostTokens(page, { "color-brand": value, "color-action": "$color-brand" });
  await setBrand("#165abc");
  const id = "demo-hero";
  const style = (styles: Record<string, string>) => call(page, "patch_layers", { ops: [{ op: "update_style", nodeId: id, styles }] });
  expect(await style({ "background-color": "$color-action" })).toMatchObject({ ok: true, value: { dropped: [] } });
  await app.locator(`[data-row="${id}"]`).click();
  await expect(app.getByLabel("Fill value", { exact: true })).toHaveValue("$color-action");
  await expect(app.getByLabel("Fill picker", { exact: true })).toHaveValue("#165abc");
  const gradient = "linear-gradient(90deg, $color-action 0%, #ffffff 100%)";
  expect(await style({ "background-image": gradient })).toMatchObject({ ok: true, value: { dropped: [] } });
  await expect(app.getByLabel("Stop 1 picker", { exact: true })).toHaveValue("#165abc");
  await setBrand("#117755");
  await expect(app.getByLabel("Stop 1 picker", { exact: true })).toHaveValue("#117755");
  await expect(app.locator(`[data-layer-id="${id}"]`)).toHaveCSS("background-image", /rgb\(17, 119, 85\)/);
  const read = await call(page, "read_layers", { id, depth: 0 });
  expect(read.value.layer.styles).toMatchObject({ "background-color": "$color-action", "background-image": gradient });
});

test("routes guarded component tools and the separate Present and Chat shortcuts through the embedded editor", async ({ page }) => {
  const app = await embed(page, BRIDGE);
  await expect(app.getByTestId("save-status")).toHaveText("Saved");
  const { value: found } = await call(page, "find_layers", { query: "Choose Team", tag: "button" });
  const { id: nodeId, rev } = found.layers[0];
  expect(await call(page, "create_component", { nodeId, expectedRev: rev })).toMatchObject({ ok: true, value: { rev: { "demo-pricing": rev + 1 } } });
  const { value } = await call(page, "instantiate_component", {
    nodeId, parentId: "demo-mobile", index: 0, expectedRev: { "demo-pricing": rev + 1, "demo-mobile": 1 },
  });
  const linked = value.createdIds[0];
  expect(await call(page, "read_layers", { id: linked })).toMatchObject({ ok: true, value: { layer: { instanceOf: nodeId } } });
  await app.locator(`[data-layer-id="${linked}"]`).click();
  await page.keyboard.press("Control+Enter");
  await expect(app.getByRole("dialog", { name: "Present preview" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).host.chips)).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(app.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+Enter");
  await expect.poll(() => page.evaluate(() => (window as any).host.chips)).toMatchObject([{ id: linked }]);
});

test("sends the selected layer to the chat as a chip", async ({ page }) => {
  const app = await embed(page, BRIDGE);
  await app.locator("[data-layer-id]", { hasText: /^Choose Team$/ }).click();
  await app.getByRole("button", { name: "Add to chat" }).first().click();
  await expect(app.getByTestId("toast")).toContainText('"Choose plan" added to your message');
  const [chip] = await page.evaluate(() => (window as any).host.chips);
  expect(chip).toMatchObject({ appId: "goat-canvas", kind: "layer", label: "Choose plan", meta: { frameId: "demo-pricing", frameName: "Pricing card", tag: "button", text: "Choose Team", rev: 1 } });
});

test("says that nothing is saved without a bridge, and offers copies by hand", async ({ page }) => {
  const app = await embed(page, "");
  await expect(app.getByTestId("save-status")).toHaveText("Not saved");
  await expect(app.getByTestId("save-status")).toBeVisible();
  await app.locator("[data-layer-id]", { hasText: /^Choose Team$/ }).click();
  await app.getByRole("button", { name: "Save PNG" }).click();
  await expect(app.getByRole("dialog").getByRole("img")).toBeVisible();
  await app.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await app.getByRole("button", { name: "Add to chat" }).first().click();
  await expect(app.getByTestId("toast").or(app.getByRole("dialog"))).toContainText(/copied for chat|Select the text/);
});
test("offers the current theme as selectable CSS when the host denies clipboard and downloads", async ({ page }) => {
  await page.addInitScript(() => { document.execCommand = () => false; });
  const app = await embed(page, BRIDGE);
  await expect(app.getByTestId("save-status")).toHaveText("Saved");
  await hostTokens(page, { "color-brand": "#165abc" });
  await app.locator("#tab-code").click();
  await app.getByRole("button", { name: "Tailwind @theme", exact: true }).click();
  const preview = app.getByTestId("code");
  await expect(preview).toContainText("--color-brand: #165abc");
  const css = (await preview.textContent())!;
  await expect(app.getByRole("button", { name: "Save .png" })).toHaveCount(0);
  for (const action of ["Copy CSS", "Save theme.css"]) {
    await app.getByRole("button", { name: action, exact: true }).click();
    const dialog = app.getByRole("dialog");
    await expect(dialog.getByRole("textbox")).toHaveValue(css);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
  }
});

const LEAVING: Record<string, (page: Page) => Promise<unknown>> = {
  "the app is loaded again": (page) => page.evaluate(() => { const frame = document.querySelector("iframe")!; frame.src = frame.src; }),
  "GOAT ends the page": (page) => page.evaluate(() => document.querySelector("iframe")!.remove()),
  // The old page stays until the new one answers, which gives its last save a moment, as a server does.
  async "the whole window is loaded again"(page) {
    await page.route("**/__shell", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.fulfill({ contentType: "text/html", body: SHELL });
    });
    await page.reload();
  },
};
for (const [how, leave] of Object.entries(LEAVING)) {
  test(`words in an open text editor are stored before ${how}`, async ({ page }) => {
    const app = await embed(page, BRIDGE);
    const status = app.getByTestId("save-status");
    await expect(status).toHaveText("Saved");
    const { value: found } = await call(page, "find_layers", { query: "Release notes, drafted" });
    const text = app.locator(`[data-layer-id="${found.layers[0].id}"]`);
    const stored = () => page.evaluate(() => (window as any).host.cells.get("canvas/frame/demo-hero")?.value ?? "");
    await text.dblclick();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Typed inside GOAT");
    expect(await status.textContent()).toBe("Unsaved changes");
    await expect(text).toHaveAttribute("data-goat-editing", "");
    await leave(page);
    await expect.poll(stored).toContain("Typed inside GOAT");
  });
}

test.describe("embedded coarse-pointer touch topbar", () => {
  test.use({ viewport: { width: 390, height: 820 }, hasTouch: true, isMobile: true });
  test("keeps 52px topbar height with zero clipped buttons on embedded touch devices", async ({ page }) => {
    const app = await embed(page, BRIDGE);
    await expect(app.getByTestId("save-status")).toHaveText("Saved");
    const metrics = await app.locator(".top-bar").evaluate((bar) => {
      const barRect = bar.getBoundingClientRect();
      const buttons = [...bar.querySelectorAll("button")].filter((el) => {
        if (el.closest(".menu")) return false;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== "none" && r.width > 0 && r.height > 0;
      });
      const minTop = Math.min(...buttons.map((b) => b.getBoundingClientRect().top));
      const maxBottom = Math.max(...buttons.map((b) => b.getBoundingClientRect().bottom));
      return {
        embedded: document.documentElement.dataset.embedded,
        barHeight: Math.round(barRect.height),
        minTop: Math.round(minTop),
        maxBottom: Math.round(maxBottom),
        barBottom: Math.round(barRect.bottom),
      };
    });
    expect(metrics.embedded).toBe("true");
    expect(metrics.barHeight).toBe(52);
    expect(metrics.minTop).toBeGreaterThanOrEqual(0);
    expect(metrics.maxBottom).toBeLessThanOrEqual(metrics.barBottom + 1);
  });
});
