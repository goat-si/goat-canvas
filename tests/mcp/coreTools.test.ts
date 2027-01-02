import { describe, expect, it } from "vitest";
import { transformWithOxc } from "vite";
import manifest from "../../goat-app.json" with { type: "json" };
import { createDemoDoc } from "../../src/core/seed.ts";
import { openBridge } from "../../src/mcp/bridge.ts";
import { callForMcp, createEngine, type McpEngine, type McpHost } from "../../src/mcp/engine.ts";
import { GUIDE_TOPICS } from "../../src/mcp/guides.ts";
import { answer, INSTRUCTIONS } from "../../src/mcp/rpc.ts";
import { TOOLS } from "../../src/mcp/schemas.ts";
import { Editor } from "../../src/state/editor.ts";

function setup() {
  const editor = new Editor(createDemoDoc());
  const pulses: string[][] = [];
  editor.onPulse = (ids) => pulses.push([...ids]);
  const host: McpHost = {
    live: true,
    getDoc: () => editor.state.doc,
    getPageId: () => editor.state.pageId,
    getSelection: () => editor.state.selection,
    commit: (result, label) => editor.commitPatch(result, label, "agent"),
    comment: (anchor, author, body) => editor.comment(anchor, author, body, "agent"),
    reply: (id, author, body) => editor.reply(id, author, body, "agent"),
    resolve: (id, resolved) => editor.resolve(id, resolved, "agent"),
    screenshot: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2 }),
    working: null,
    picture: async () => ({ dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2, scale: 1 }),
  };
  return { editor, pulses, engine: createEngine(host) };
}

const call = async (engine: McpEngine, name: string, args?: unknown) => (await engine.call(name, args)) as any;
const failure = (engine: McpEngine, name: string, args?: unknown) => engine.call(name, args).then(() => null, (error) => error);

describe("MCP guide, standard annotations, schema validation, freshness, and structured bridge errors", () => {
  it("places read_guide in the first 12 tools, points to it in manifest & authoring descriptions, and serves all 5 guides", async () => {
    const { engine } = setup();
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(2200);
    expect(INSTRUCTIONS).toContain('read_guide({ topic: "canvas-instructions" })');
    expect(manifest.description).toContain("read_guide");
    expect(TOOLS.findIndex((t) => t.name === "read_guide")).toBeLessThan(12);
    for (const name of ["patch_layers", "create_component", "instantiate_component", "patch_tokens", "import_html", "patch_pages"]) {
      const tool = TOOLS.find((t) => t.name === name)!;
      expect(tool.description.slice(0, 120)).toContain("read_guide");
    }

    const init = await answer(engine, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    expect((init as { result: { instructions: string } }).result.instructions).toBe(INSTRUCTIONS);

    for (const topic of GUIDE_TOPICS) {
      const guide = await call(engine, "read_guide", { topic });
      expect(guide).toMatchObject({ topic, title: expect.any(String), topics: [...GUIDE_TOPICS] });
      expect(guide.content).toContain("#");
    }

    const unknown = await failure(engine, "read_guide", { topic: "does-not-exist" });
    expect(unknown).toMatchObject({
      code: "invalid_args",
      details: { path: "read_guide.topic", allowed: [...GUIDE_TOPICS], hint: expect.any(String) },
    });
    for (const topic of GUIDE_TOPICS) expect(unknown.message).toContain(topic);
  });

  it("emits only standard MCP 1.32 annotations on every tool and enforces maxItems, maxLength, and typed record maps", async () => {
    const { engine } = setup();
    const listed = (await answer(engine, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: any[] } };
    expect(listed.result.tools).toHaveLength(TOOLS.length);
    for (const tool of listed.result.tools) {
      expect(Object.keys(tool.annotations).sort()).toEqual(["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"]);
      expect(tool.annotations.readOnlyHint).toBe(tool.readOnly);
      expect(tool.annotations.openWorldHint).toBe(false);
    }

    // Typed record map enforcement on find_layers.styleFilters
    expect(await failure(engine, "find_layers", { styleFilters: { color: { nested: true } } })).toMatchObject({
      code: "invalid_args",
      details: { path: "find_layers.styleFilters.color" },
    });

    // maxItems enforcement on 1-100 batch tools
    expect(await failure(engine, "read_styles", { ids: [] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "read_styles", { ids: Array.from({ length: 101 }, (_, i) => `n${i}`) })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "measure_layers", { ids: Array.from({ length: 101 }, (_, i) => `n${i}`) })).toMatchObject({ code: "invalid_args" });

    // maxLength enforcement (512 KiB) on import_html
    expect(await failure(engine, "import_html", { parentId: "demo-pricing", html: "<p>" + "a".repeat(512 * 1024) + "</p>" })).toMatchObject({ code: "invalid_args" });
  });

  it("preserves structured error objects across bridge.ts without flattening details to strings", async () => {
    const { engine } = setup();
    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    const win = {
      goat: { tools: { handle: (name: string, fn: (args: unknown) => Promise<unknown>) => { handlers.set(name, fn); return () => handlers.delete(name); } } },
      parent: {},
      location: { origin: "https://canvas.example" },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as Window;
    const close = openBridge(engine, win);
    try {
      const err = (await handlers.get("patch_layers")!({ expectedRev: 99, ops: [{ op: "rename", nodeId: "demo-hero", name: "X" }] }).catch((e) => e)) as { message: string };
      expect(err).toMatchObject({
        error: "conflict",
        code: "conflict",
        details: { currentRev: { "demo-hero": 1 }, hint: expect.any(String) },
      });
      // Host relays that forward only { code, message } still receive serialized details in message.
      expect(err.message).toContain('"demo-hero":1');

      const badGuide = await handlers.get("read_guide")!({ topic: "unknown" }).catch((e) => e);
      expect(badGuide).toMatchObject({
        error: "invalid_args",
        details: { path: "read_guide.topic", allowed: [...GUIDE_TOPICS], hint: expect.any(String) },
      });

      const mcpErr = await callForMcp(engine, "patch_layers", { expectedRev: 99, ops: [{ op: "rename", nodeId: "demo-hero", name: "X" }] });
      expect(mcpErr.isError).toBe(true);
      expect(mcpErr.structuredContent).toMatchObject({
        error: "conflict",
        currentRev: { "demo-hero": 1 },
        details: { currentRev: { "demo-hero": 1 } },
      });
    } finally {
      close();
    }
  });

  it("includes compact freshness metadata on list_frames, read_layers, read_selection, and list_tokens", async () => {
    const { engine } = setup();
    const frames = await call(engine, "list_frames");
    const layers = await call(engine, "read_layers", { id: "demo-hero", depth: 1 });
    const selection = await call(engine, "read_selection");
    const tokens = await call(engine, "list_tokens");
    const hash = frames.contentHash.tokens;
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    for (const response of [frames, layers, selection, tokens]) {
      expect(response).toMatchObject({ docName: expect.any(String), pageId: "page-1", contentHash: { tokens: hash } });
    }
  });
});

describe("Design tokens patch_tokens & optimistic hash concurrency", () => {
  it("upserts canonical stored names across 4 kinds, renames across layers, supports replaceWith on in-use delete, and commits via agent path", async () => {
    const { editor, pulses, engine } = setup();
    const initial = await call(engine, "list_tokens");
    const hash0 = initial.contentHash.tokens;
    expect(initial.kinds).toEqual(["Color", "Spacing", "Radius", "Font"]);

    const upserted = await call(engine, "patch_tokens", {
      expectedTokenHash: hash0,
      ops: [
        { op: "upsert", name: "primary", kind: "Color", value: "#0b6b45" },
        { op: "upsert", name: "color-action", value: "$color-primary" },
        { op: "upsert", name: "card", kind: "Spacing", value: "24px" },
        { op: "upsert", name: "md", kind: "Radius", value: "8px" },
      ],
    });
    expect(upserted.created.sort()).toEqual(["color-action", "color-primary", "radius-md", "spacing-card"]);
    const hash1 = upserted.contentHash.tokens;
    expect(hash1).not.toBe(hash0);

    // Stale token hash is rejected atomically with currentTokenHash.
    expect(await failure(engine, "patch_tokens", { expectedTokenHash: hash0, ops: [{ op: "upsert", name: "color-muted", value: "#666666" }] })).toMatchObject({
      code: "conflict",
      details: { currentTokenHash: hash1 },
    });

    // Rejects cyclic and unsafe CSS token values without mutating document.
    expect(await failure(engine, "patch_tokens", { ops: [{ op: "upsert", name: "a", value: "$b" }, { op: "upsert", name: "b", value: "$a" }] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "patch_tokens", { ops: [{ op: "upsert", name: "evil", value: "url(https://evil.example/x.png)" }] })).toMatchObject({ code: "invalid_args" });

    // Bind a layer to $color-primary and verify usage, rename, agent pulse, and rev bump.
    const heroRev = editor.state.doc.frames["demo-hero"]!.rev;
    await call(engine, "patch_layers", {
      expectedRev: heroRev,
      ops: [{ op: "update_style", nodeId: "demo-hero", styles: { "background-color": "$color-primary" } }],
    });
    const withUsage = await call(engine, "list_tokens", { prefix: "color-", includeUsage: true });
    expect(withUsage.count).toBe(2);
    const primaryEntry = withUsage.tokens.find((t: { name: string }) => t.name === "color-primary");
    expect(primaryEntry).toMatchObject({ name: "color-primary", displayName: "primary", kind: "Color", used: true, resolved: "#0b6b45" });
    expect(primaryEntry.usedBy.nodeIds).toContain("demo-hero");
    expect(primaryEntry.usedBy.tokenRefs).toContain("color-action");

    expect((await call(engine, "list_tokens", { format: "css" })).css).toContain("--color-primary: #0b6b45;");
    expect((await call(engine, "list_tokens", { format: "tailwind" })).css).toContain("@theme {");

    const pulseBefore = pulses.length;
    const renamed = await call(engine, "patch_tokens", {
      expectedTokenHash: hash1,
      ops: [{ op: "rename", from: "color-primary", to: "color-accent" }],
    });
    expect(renamed.updatedNodes).toContain("demo-hero");
    expect(renamed.rev["demo-hero"]).toBe(heroRev + 2);
    expect(pulses.length).toBeGreaterThan(pulseBefore);
    expect(editor.state.doc.nodes["demo-hero"]!.styles["background-color"]).toBe("$color-accent");
    expect(editor.state.doc.tokens!["color-action"]).toBe("$color-accent");

    // In-use delete WITHOUT replaceWith is refused atomically, including delete+rename reuse bypass.
    expect(await failure(engine, "patch_tokens", { ops: [{ op: "delete", name: "color-accent" }] })).toMatchObject({ code: "invalid_target" });
    expect(await failure(engine, "patch_tokens", {
      ops: [
        { op: "upsert", name: "color-other", value: "#222222" },
        { op: "delete", name: "color-accent" },
        { op: "rename", from: "color-other", to: "color-accent" },
      ],
    })).toMatchObject({ code: "invalid_target" });
    expect(editor.state.doc.tokens!["color-accent"]).toBe("#0b6b45");

    // In-use delete WITH replaceWith rebinds references and deletes atomically.
    const replaced = await call(engine, "patch_tokens", {
      ops: [
        { op: "upsert", name: "color-brand-v2", value: "#095c3a" },
        { op: "delete", name: "color-accent", replaceWith: "color-brand-v2" },
      ],
    });
    expect(replaced.deleted).toEqual(["color-accent"]);
    expect(replaced.replaced).toEqual([{ from: "color-accent", with: "color-brand-v2" }]);
    expect(editor.state.doc.nodes["demo-hero"]!.styles["background-color"]).toBe("$color-brand-v2");
    expect(editor.state.doc.tokens!["color-action"]).toBe("$color-brand-v2");
    expect(editor.state.doc.tokens!["color-accent"]).toBeUndefined();

    // Undo restores the previous token map and layer binding.
    editor.undo();
    expect(editor.state.doc.tokens!["color-accent"]).toBe("#0b6b45");
    expect(editor.state.doc.nodes["demo-hero"]!.styles["background-color"]).toBe("$color-accent");
  });
});

describe("HTML+Tailwind import_html security, JSX refusal, data-* stripping, aria-owns scoping, and read_code", () => {
  it("refuses JSX expressions, fragments, self-closing raw-text tags, and child expressions with jsx_not_supported while keeping {{name}} and linear runtime", async () => {
    const { editor, engine } = setup();
    const before = editor.state.doc;

    const jsxSamples = [
      '<button onClick={() => go(1)}>Buy</button>',
      '<div style={{ backgroundColor: "#fff" }}>Card</div>',
      '<><div>Fragment</div></>',
      '<div {...props}>Spread</div>',
      '<div>{/* comment */}Hi</div>',
      '<div>{ /* secret */ }Hi</div>',
      '<div><textarea className="x" /><button onClick={() => save(1)}>Go</button></div>',
      '<div><textarea>x</textareaX><button onClick={() => save(1)}>Go</button></div>',
      '<ul>{items.map((i) => <li>{i}</li>)}</ul>',
      '<div>{open && <p>Shown</p>}</div>',
      '<div>{ok ? <span>Yes</span> : <span>No</span>}</div>',
    ];
    for (const html of jsxSamples) {
      expect(await failure(engine, "import_html", { parentId: "demo-pricing", html })).toMatchObject({ code: "jsx_not_supported" });
      expect(await failure(engine, "patch_layers", {
        ops: [{ op: "insert", parentId: "demo-pricing", parseTailwind: true, node: { html } }],
      })).toMatchObject({ code: "jsx_not_supported" });
    }
    expect(editor.state.doc).toBe(before);

    // Mustache placeholders like {{name}} stay valid plain HTML.
    const mustache = await call(engine, "import_html", { parentId: "demo-pricing", html: '<p class="text-sm">Hello {{name}}</p>' });
    expect(editor.state.doc.nodes[mustache.createdIds[0]]!.text).toBe("Hello {{name}}");

    // Pathological inputs must finish in linear time (no quadratic/cubic blowup).
    const pathological = [
      `<title>${"</title".repeat(30_000)}</title><p>Done</p>`,
      `<p>${"{".repeat(64_000)}</p>`,
      `<p>${"{?".repeat(8_000)}</p>`,
      `<p>${"{{a ".repeat(8_000)}</p>`,
      `<p>${"{'".repeat(8_000)}</p>`,
    ];
    const start = performance.now();
    for (const sample of pathological) {
      await call(engine, "import_html", { parentId: "demo-pricing", html: sample });
    }
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("imports plain HTML+Tailwind, strips XSS/external URLs/data-* framework attrs, scopes aria-owns, and JSON-serializes react-inline styles", async () => {
    const { editor, engine } = setup();
    await call(engine, "patch_tokens", { ops: [{ op: "upsert", name: "color-brand", value: "#0b6b45" }] });
    const rev = editor.state.doc.frames["demo-pricing"]!.rev;

    const imported = await call(engine, "import_html", {
      parentId: "demo-pricing",
      expectedRev: rev,
      viewportWidth: 1024,
      html: `
        <div className="flex flex-col md:flex-row gap-4 p-6 bg-(--color-brand) order-constructor" style="border-radius: 12px; color: #ffffff" data-hx-on="alert(1)" data-x-init="evil()" data-bs-html="true" aria-owns="menu-1" onclick="alert(1)">
          <span id="menu-1" class="text-sm font-semibold">Safe badge</span>
          <a href="javascript:alert(2)">Bad link</a>
          <img src="https://evil.example/a.png" alt="bad">
          <script>alert(3)</script>
          <div style="background-image: url(https://evil.example/b.png)">Evil bg</div>
        </div>
      `,
    });

    expect(imported.createdIds).toHaveLength(1);
    const rootId = imported.createdIds[0] as string;
    const node = editor.state.doc.nodes[rootId]!;
    expect(node.styles).toMatchObject({
      display: "flex",
      "flex-direction": "row",
      gap: "16px",
      "padding-top": "24px",
      "background-color": "$color-brand",
      "border-radius": "12px",
      color: "#ffffff",
    });

    // Security invariants: no script, javascript:, onclick, external URLs, or data-* survive.
    const serialized = JSON.stringify(editor.state.doc.nodes);
    expect(serialized).not.toMatch(/alert\(|javascript:|evil\.example|onclick|data-hx-on|data-x-init|data-bs-html/i);
    expect(imported.dropped.join("\n")).toContain("<script>");
    expect(imported.dropped.join("\n")).toContain("external url()");
    expect(imported.dropped.join("\n")).toContain("data-hx-on");

    // Verify aria-owns IDREFS are scoped on export and user data-* attrs injected directly are stripped on export.
    await call(engine, "patch_layers", {
      ops: [{ op: "update_attrs", nodeId: rootId, attrs: { "data-hx-on": "still-stripped-on-export" } }],
    });
    const htmlClean = await call(engine, "read_code", { id: rootId, format: "html", includeNodeIds: false });
    expect(htmlClean.code).toContain('aria-owns="demo-pricing-menu-1"');
    expect(htmlClean.code).not.toContain("data-hx-on");
    expect(htmlClean.code).not.toContain("data-node-id");

    const htmlIds = await call(engine, "read_code", { id: rootId, format: "html", includeNodeIds: true });
    expect(htmlIds.code).toContain(`data-node-id="${rootId}"`);
    expect(htmlIds.code).not.toContain("data-hx-on");

    const reactClean = await call(engine, "read_code", { id: "demo-mobile", format: "react", includeNodeIds: false });
    expect(reactClean.code).not.toContain("data-node-id");
    await transformWithOxc(reactClean.code, "Mobile.tsx");

    const reactIds = await call(engine, "read_code", { id: "demo-mobile", format: "react", includeNodeIds: true });
    expect(reactIds.code).toContain('data-node-id="demo-mobile"');
    await transformWithOxc(reactIds.code, "MobileIds.tsx");

    const reactInline = await call(engine, "read_code", { id: rootId, format: "react-inline" });
    expect(reactInline.code).toContain('style={{"');
    expect(reactInline.code).not.toContain("data-hx-on");
    await transformWithOxc(reactInline.code, "CardInline.tsx");

    const standalone = await call(engine, "read_code", { id: rootId, format: "html-standalone" });
    expect(standalone.code).toContain("<!doctype html>");
    expect(standalone.code).toContain("--color-brand: #0b6b45;");
    expect(standalone.code).not.toContain("data-hx-on");

    const themeCss = await call(engine, "read_code", { format: "theme-css" });
    expect(themeCss.code).toContain("@theme {");
    expect(themeCss.code).toContain("--color-brand: #0b6b45;");
  });
});

describe("Inspection, fonts, find_layers filters, and patch_pages invariants", () => {
  it("inspects read_styles (cascading inherit & expanding $tokens), measure_layers, styleFilters/byFrame, and list_fonts", async () => {
    const { editor, engine } = setup();
    await call(engine, "patch_tokens", {
      ops: [
        { op: "upsert", name: "color-brand", value: "#0b6b45" },
        { op: "upsert", name: "font-display", value: "'Inter', sans-serif" },
      ],
    });
    await call(engine, "patch_layers", {
      ops: [{ op: "update_style", nodeId: "demo-hero", styles: { "background-color": "$color-brand", "font-family": "$font-display", color: "#112233", "font-size": "20px" } }],
    });
    const inserted = await call(engine, "patch_layers", {
      ops: [{
        op: "insert",
        parentId: "demo-hero",
        node: {
          tag: "div",
          children: [
            { tag: "h1", text: "Heading" },
            { tag: "button", text: "Action" },
            { tag: "pre", children: [{ tag: "span", text: "mono" }] },
            { tag: "strong", children: [{ tag: "span", text: "bold" }] },
          ],
        },
      }],
    });
    const wrapper = editor.state.doc.nodes[inserted.createdIds[0]]!;
    const [h1Id, btnId, preId, strongId] = wrapper.children as [string, string, string, string];
    const preSpanId = editor.state.doc.nodes[preId]!.children[0]!;
    const strongSpanId = editor.state.doc.nodes[strongId]!.children[0]!;

    const computed = await call(engine, "read_styles", { ids: ["demo-hero", h1Id, btnId, preSpanId, strongSpanId, "missing-id"] });
    expect(computed.notFound).toEqual(["missing-id"]);
    expect(computed.styles["demo-hero"]["background-color"]).toBe("#0b6b45");
    expect(computed.styles["demo-hero"]["font-family"]).toBe("'Inter', sans-serif");
    // Real cascade resolves `inherit` and propagates ancestor baselines (`pre` -> mono, `strong` -> 700).
    expect(computed.styles[h1Id]["font-size"]).toBe("20px");
    expect(computed.styles[btnId].color).toBe("#112233");
    expect(computed.styles[preSpanId]["font-family"]).toContain("monospace");
    expect(computed.styles[strongSpanId]["font-weight"]).toBe("700");

    // Numeric style filter matches `20px`, and inherited color matches buttons.
    const byFontSize = await call(engine, "find_layers", { tag: "h1", styleFilters: { "font-size": 20 } });
    expect(byFontSize.layers.map((l: { id: string }) => l.id)).toContain(h1Id);
    const byInheritedColor = await call(engine, "find_layers", { tag: "button", styleFilters: { color: "#112233" } });
    expect(byInheritedColor.layers.map((l: { id: string }) => l.id)).toContain(btnId);

    const info = await call(engine, "measure_layers", { ids: ["demo-hero", "demo-pricing", "missing-id"] });
    expect(info.notFound).toEqual(["missing-id"]);
    expect(info.nodes).toHaveLength(2);
    expect(info.nodes[0]).toMatchObject({
      id: "demo-hero",
      frameId: "demo-hero",
      rev: expect.any(Number),
      measured: expect.any(Boolean),
      bounds: { x: 0, y: 0, width: expect.any(Number), height: expect.any(Number) },
      textContent: expect.any(String),
      component: false,
      instanceOf: null,
    });

    const byColor = await call(engine, "find_layers", { styleFilters: { backgroundColor: "rgb(11, 107, 69)" } });
    expect(byColor.layers.map((l: { id: string }) => l.id)).toContain("demo-hero");
    expect(byColor.byFrame["demo-hero"]).toMatchObject({ frameId: "demo-hero", count: expect.any(Number) });

    const fonts = await call(engine, "list_fonts", { familyNames: ["sans-serif", "NonExistentDisplayFontXYZ"] });
    expect(fonts.builtinStacks.sans).toBeTruthy();
    expect(fonts.documentFamilies.some((f: { family: string }) => f.family === "Inter")).toBe(true);
    expect(fonts.missing).toContain("NonExistentDisplayFontXYZ");
    expect(fonts.missing).not.toContain("sans-serif");
  });

  it("enforces patch_pages invariants: non-switching create, permutation reorder, non-empty delete requires force: true, and refuses last page", async () => {
    const { editor, engine } = setup();
    expect(editor.state.pageId).toBe("page-1");

    // Cannot delete the last remaining page.
    expect(await failure(engine, "patch_pages", { ops: [{ op: "delete", pageId: "page-1", force: true }] })).toMatchObject({ code: "invalid_target" });

    // Create two pages in one atomic batch; MUST NOT switch the user's active page.
    const created = await call(engine, "patch_pages", {
      ops: [
        { op: "create", name: "Flows" },
        { op: "create", name: "Archive", index: 1 },
      ],
    });
    expect(editor.state.pageId).toBe("page-1");
    const [p2Id, p3Id] = created.createdPageIds as [string, string];
    expect(editor.state.doc.pages.map((p) => p.name)).toEqual(["Page 1", "Archive", "Flows"]);

    // Atomic rename rejects unknown page without mutating.
    expect(await failure(engine, "patch_pages", {
      ops: [{ op: "rename", pageId: "page-1", name: "Home" }, { op: "rename", pageId: "missing", name: "X" }],
    })).toMatchObject({ code: "not_found" });
    expect(editor.state.doc.pages[0]!.name).toBe("Page 1");

    await call(engine, "patch_pages", {
      ops: [{ op: "rename", pageId: "page-1", name: "Home" }, { op: "rename", pageId: p2Id, name: "Checkout" }],
    });
    expect(editor.state.doc.pages.map((p) => p.name)).toEqual(["Home", "Archive", "Checkout"]);

    // reorder refuses partial, duplicate, or unknown permutations.
    expect(await failure(engine, "patch_pages", { ops: [{ op: "reorder", pageIds: ["page-1", p2Id] }] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "patch_pages", { ops: [{ op: "reorder", pageIds: ["page-1", "page-1", p2Id] }] })).toMatchObject({ code: "invalid_args" });
    expect(await failure(engine, "patch_pages", { ops: [{ op: "reorder", pageIds: ["page-1", p2Id, "nope"] }] })).toMatchObject({ code: "invalid_args" });

    await call(engine, "patch_pages", { ops: [{ op: "reorder", pageIds: [p2Id, "page-1", p3Id] }] });
    expect(editor.state.doc.pages.map((p) => p.id)).toEqual([p2Id, "page-1", p3Id]);

    // list_frames({ pageId }) returns the requested pageId in freshness metadata.
    const p2Frames = await call(engine, "list_frames", { pageId: p2Id });
    expect(p2Frames.pageId).toBe(p2Id);

    // Numeric expectedRev on a metadata-only page op is rejected rather than ignored.
    expect(await failure(engine, "patch_pages", { expectedRev: 999, ops: [{ op: "rename", pageId: p2Id, name: "ShouldFail" }] })).toMatchObject({ code: "invalid_args" });

    // Non-empty page delete refuses unless force: true.
    const frameOnP3 = await call(engine, "patch_layers", {
      ops: [{ op: "insert", parentId: p3Id, node: { tag: "div", name: "Temp board" } }],
    });
    const frameId = frameOnP3.createdIds[0] as string;
    await call(engine, "comments", { action: "add", id: frameId, body: "Will be deleted with page" });

    expect(await failure(engine, "patch_pages", { ops: [{ op: "delete", pageId: p3Id }] })).toMatchObject({ code: "invalid_target" });
    expect(await failure(engine, "patch_pages", { expectedRev: 99, ops: [{ op: "delete", pageId: p3Id, force: true }] })).toMatchObject({ code: "conflict" });

    const del = await call(engine, "patch_pages", { expectedRev: frameOnP3.rev[frameId], ops: [{ op: "delete", pageId: p3Id, force: true }] });
    expect(del.deletedPageIds).toEqual([p3Id]);
    expect(del.deletedFrames).toEqual([frameId]);
    expect(editor.state.doc.frames[frameId]).toBeUndefined();
    expect(Object.values(editor.state.doc.comments).filter((c) => c.pageId === p3Id)).toEqual([]);

    editor.undo();
    expect(editor.state.doc.pages.some((p) => p.id === p3Id)).toBe(true);
    expect(editor.state.doc.frames[frameId]).toBeDefined();
  });
});
