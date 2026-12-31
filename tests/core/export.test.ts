import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformWithOxc } from "vite";
import { describe, expect, it } from "vitest";
import { exportCanvasFile, exportInlineHtml, exportReactTailwind, exportStandaloneHtml, parseCanvasFile } from "../../src/core/codegen.ts";
import { addComment } from "../../src/core/comments.ts";
import { importHtml } from "../../src/core/importHtml.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { scopeValue } from "../../src/core/sanitizer.ts";
import { createDemoDoc } from "../../src/core/seed.ts";
import { toTailwind } from "../../src/core/tailwind.ts";
import type { CanvasDoc, LayerTreeInput } from "../../src/core/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

const demo = createDemoDoc();

/** Runs the exported component as an app would. */
async function render(code: string): Promise<string> {
  const { code: script } = await transformWithOxc(code, "Export.tsx", { jsx: { runtime: "classic" } });
  const name = /export function (\w+)/.exec(script)![1]!;
  const component = new Function("React", `${script.replace("export function", "function")}\nreturn ${name};`)({ createElement }) as () => null;
  return renderToStaticMarkup(createElement(component));
}

const branded = (): CanvasDoc => ({
  ...apply(sampleDoc(), [
    { op: "update_style", nodeId: "row", styles: { "background-color": "$brand", "padding-top": "$space", color: "$missing", "border-bottom": "1px solid $ink" } },
    { op: "insert", parentId: "row", node: { id: "icon", tag: "svg", attrs: { viewBox: "0 0 24 24", fill: "$ink", "stroke-width": 2, "aria-label": "Costs $ink" }, children: [{ tag: "path", attrs: { d: "M0 0h9", "stroke-linecap": "round" } }] } },
  ]),
  tokens: { brand: "#0b6b45", ink: "$dark", dark: "#111111", space: "12px", unused: "1px" },
});

describe("React and Tailwind export", () => {
  it("extracts a single component with local text, fill and visibility props that render like detached copies", async () => {
    const linked = applyLayerPatches(sampleDoc(), [
      { op: "create_component", nodeId: "row" },
      { op: "instantiate_component", nodeId: "row", parentId: "side" },
      { op: "instantiate_component", nodeId: "row", parentId: "side" },
    ]);
    const [first, second] = linked.created;
    const [a, b] = linked.doc.nodes[first!]!.children;
    const doc = apply(linked.doc, [
      { op: "update_text", nodeId: a!, text: 'Buy <2> & {"save"}' },
      { op: "update_style", nodeId: first!, styles: { background: "#166534" } },
      { op: "toggle", nodeId: b!, hidden: true },
      { op: "update_attrs", nodeId: a!, attrs: { title: "Checkout" } },
    ]);
    const code = exportReactTailwind(doc, "side");
    expect(code.match(/function Row\(/g)).toHaveLength(1);
    expect(code.match(/<Row\b/g)).toHaveLength(2);
    expect(code).toContain("Visible");
    expect(code).toContain("Text");
    const plain = apply(doc, [{ op: "detach_instance", nodeId: first! }, { op: "detach_instance", nodeId: second! }]);
    for (const id of ["side", first!]) {
      expect(await render(exportReactTailwind(doc, id))).toBe(await render(exportReactTailwind(plain, id)));
      expect(exportInlineHtml(doc, id)).toBe(exportInlineHtml(plain, id));
    }
    const loaded = parseCanvasFile(exportCanvasFile(doc));
    expect(loaded.errors).toEqual([]);
    expect(loaded.dropped).toEqual([]);
    expect(exportReactTailwind(loaded.doc!, "side")).toBe(code);
    expect(loaded.doc!.nodes[a!]!.text).toBe('Buy <2> & {"save"}');
  });

  it("disambiguates identical names and permits a local visibility override of a hidden source", async () => {
    const linked = applyLayerPatches(sampleDoc(), [
      { op: "rename", nodeId: "title", name: "Row" },
      { op: "rename", nodeId: "side", name: "Row" },
      { op: "toggle", nodeId: "a", hidden: true },
      { op: "create_component", nodeId: "row" },
      { op: "create_component", nodeId: "title" },
      { op: "instantiate_component", nodeId: "row", parentId: "side" },
      { op: "instantiate_component", nodeId: "title", parentId: "side" },
    ]);
    const a = linked.doc.nodes[linked.created[0]!]!.children[0]!;
    const doc = apply(linked.doc, [{ op: "toggle", nodeId: a, hidden: false }]);
    const code = exportReactTailwind(doc, "side");
    expect(new Set([...code.matchAll(/function (\w+)\(/g)].map((match) => match[1])).size).toBe(3);
    const html = await render(code);
    expect(html).toContain("First");
    expect(html).toContain("Hello");
  });
  it("renders in React and imports back as the same layers with the same classes", async () => {
    for (const id of Object.keys(demo.frames)) {
      const { root, dropped } = importHtml(await render(exportReactTailwind(demo, id)));
      expect(dropped).toEqual([]);
      const compare = (nodeId: string, back: LayerTreeInput, top = false): void => {
        const node = demo.nodes[nodeId]!;
        expect([back.tag, back.text]).toEqual([node.tag, node.text]);
        expect(back.attrs).toEqual(Object.fromEntries(Object.entries(node.attrs).map(([name, value]) => [name, scopeValue(name, value, id)])));
        const classes = (styles: Readonly<Record<string, string>>) => toTailwind(styles).sort();
        if (top) expect(classes(back.styles as Record<string, string>)).toEqual(expect.arrayContaining(classes(node.styles)));
        else expect(classes(back.styles as Record<string, string>), node.name).toEqual(classes(node.styles));
        expect(back.children ?? []).toHaveLength(node.children.length);
        node.children.forEach((child, i) => compare(child, back.children![i] as LayerTreeInput));
      };
      compare(id, root!, true);
    }
  });

  it("writes drawings with JSX names and defines the tokens it uses on the top element", async () => {
    const code = exportReactTailwind(branded(), "row");
    expect(code).toContain('<svg viewBox="0 0 24 24" fill="#111111" strokeWidth="2" aria-label="Costs $ink"');
    expect(code).toContain('strokeLinecap="round"');
    expect(code).toContain("bg-(color:--brand)");
    expect(code).toContain("[--brand:#0b6b45] [--ink:var(--dark)] [--dark:#111111]");
    expect(code).not.toMatch(/missing|unused|stroke-width|text-\(/);
    const html = await render(code);
    expect(importHtml(html).root!.styles).toMatchObject({ "background-color": "#0b6b45", "padding-top": "12px", "border-bottom": "1px solid #111111" });
    expect(importHtml(html, { tokens: branded().tokens! }).root!.styles).toMatchObject({ "background-color": "$brand", "border-bottom": "1px solid $ink" });
  });
});

describe("HTML export", () => {
  it("resolves tokens in inline styles", () => {
    const html = exportInlineHtml(branded(), "row");
    expect(html).toContain("background-color: #0b6b45");
    expect(html).toContain("border-bottom: 1px solid #111111");
    expect(html).toContain('fill="#111111"');
    expect(html).toContain('aria-label="Costs $ink"');
    expect(html).not.toMatch(/\$brand|var\(|missing/);
  });

  it("writes a page that stands alone, with named classes and variables", () => {
    const page = exportStandaloneHtml(branded(), "hero", { title: "A <b>", lang: 'x"' });
    expect(page).toMatch(/^<!doctype html>\n<html lang="en">/);
    expect(page).toContain("<title>A &lt;b&gt;</title>");
    expect(page).toContain(":root {\n  --brand: #0b6b45;");
    expect(page).toMatch(/\.row \{[^}]*background-color: var\(--brand\);/);
    expect(page).toContain('<div class="row">');
    for (const id of Object.keys(demo.frames)) {
      const whole = exportStandaloneHtml(demo, id);
      expect(whole).not.toMatch(/<script|<link|https?:\/\/(?!www\.w3\.org\/2000\/svg)|url\((?!#)| style=/);
      const defined = new Set([...whole.matchAll(/^\.([\w-]+) \{$/gm)].map(([, name]) => name));
      for (const [, name] of whole.matchAll(/ class="([^"]+)"/g)) expect(defined.has(name)).toBe(true);
      expect(whole.match(/<(button|h[1-3]|p|li|svg)\b/g)).toEqual(exportInlineHtml(demo, id).match(/<(button|h[1-3]|p|li|svg)\b/g));
    }
  });

  it("lets no layer name, text or token leave its place", () => {
    const doc = apply(sampleDoc(), [{ op: "rename", nodeId: "a", name: "</style><script>x" }, { op: "update_text", nodeId: "a", text: "</style><script>x</script>" }]);
    const page = exportStandaloneHtml({ ...doc, tokens: { x: "</style><script>" } }, "hero", { title: "</title><script>" });
    expect(page).not.toContain("<script>");
    expect(page.match(/<\/style>/g)).toHaveLength(1);
  });
});

describe("canvas file", () => {
  it("reads back the same document", () => {
    const doc = addComment({ ...demo, tokens: { brand: "#0b6b45" } }, { pageId: "page-1", frameId: "demo-hero" }, "Jun", "Shorter?").doc;
    const { doc: back, errors, dropped } = parseCanvasFile(exportCanvasFile(doc));
    expect([errors, dropped]).toEqual([[], []]);
    expect(back).toEqual(doc);
    const plain = parseCanvasFile(exportCanvasFile(demo)).doc!;
    expect("tokens" in plain).toBe(false);
  });

  it("refuses files it cannot trust to be whole, with the reason", () => {
    const file = () => JSON.parse(exportCanvasFile(sampleDoc())) as { format: string; version: number; index: { pages: object[] }; frames: { frame: { id: string }; nodes: { id: string }[] }[] };
    const refused = (change: (value: ReturnType<typeof file>) => void) => {
      const value = file();
      change(value);
      const result = parseCanvasFile(JSON.stringify(value));
      expect(result.doc).toBeNull();
      return result.errors.join();
    };
    for (const text of ["", "{", "null", "[]", '"x"']) expect(parseCanvasFile(text).doc, text).toBeNull();
    expect(refused((value) => { value.format = "other"; })).toContain("not a GOAT Canvas document");
    expect(refused((value) => { value.version = 2; })).toContain("version 2");
    expect(refused((value) => { value.index.pages = []; })).toContain("pages");
    expect(refused((value) => { value.index.pages.push(value.index.pages[0]!); })).toContain("Two pages");
    expect(refused((value) => { value.frames.push(value.frames[0]!); })).toContain("Two artboards");
    expect(refused((value) => { value.frames[1]!.nodes.push({ ...value.frames[0]!.nodes[1]!, parentId: "side" } as never); })).toContain("Two layers have the ID title");
  });

  it("refuses a chain of layers that no export could walk", () => {
    const file = JSON.parse(exportCanvasFile(sampleDoc())) as { frames: { nodes: object[] }[] };
    const chain = (length: number) => Array.from({ length }, (_, i) => ({ id: `d${i}`, tag: "div", parentId: i === 0 ? "side" : `d${i - 1}`, children: [], styles: {}, attrs: {} }));
    const base = file.frames[1]!.nodes;
    file.frames[1]!.nodes = [...base, ...chain(3000)];
    expect(parseCanvasFile(JSON.stringify(file)).errors.join()).toContain("nested more than 500");
    file.frames[1]!.nodes = [...base, ...chain(490)];
    const { doc } = parseCanvasFile(JSON.stringify(file));
    for (const write of [exportInlineHtml, exportReactTailwind, exportStandaloneHtml]) expect(write(doc!, "side")).toContain("div");
  });

  it("leaves out what is broken or hostile, names it and keeps a sound document", () => {
    const file = JSON.parse(exportCanvasFile(sampleDoc())) as { tokens?: object; comments: unknown[]; frames: { frame: object; nodes: { id: string; parentId: string | null; styles: object; attrs: object }[] }[] };
    file.frames.push({ frame: { id: "bad" }, nodes: [] });
    file.frames[0]!.nodes[1]!.parentId = "nowhere";
    file.frames[0]!.nodes[2]!.styles = { background: "url(https://evil.example/x)" };
    file.frames[1]!.frame = { ...file.frames[1]!.frame, pageId: "gone" };
    file.comments.push({ v: 1 });
    file.tokens = { ok: "1px", bad: "url(https://evil.example/x)" };
    const { doc, dropped } = parseCanvasFile(JSON.stringify(file));
    expect(treeProblems(doc!)).toEqual([]);
    expect(Object.keys(doc!.frames)).toEqual(["hero", "side"]);
    expect(doc!.nodes.title).toBeUndefined();
    expect(doc!.tokens).toEqual({ ok: "1px" });
    expect(JSON.stringify(doc)).not.toContain("evil");
    for (const part of ["artboard 3: not readable", "1 layer without a valid place", "external url()", "moved to the first page", "comment 1", "token bad"]) expect(dropped.join("\n")).toContain(part);
  });
});
