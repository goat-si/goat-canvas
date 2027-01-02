// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { ARTBOARDS, BLOCKS } from "../../src/components/blocks.ts";
import { grownHeight, insertOps, placeFor } from "../../src/components/insert.ts";
import { previewImport } from "../../src/components/ImportDialog.tsx";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

describe("blocks", () => {
  it.each(BLOCKS.map((block) => [block.name, block] as const))("%s goes in twice and loses nothing to the sanitizer", (_name, block) => {
    let doc = sampleDoc();
    for (let i = 0; i < 2; i += 1) {
      const result = applyLayerPatches(doc, insertOps(doc, "page-1", { parentId: "side", index: 0 }, { ...block }));
      expect(result.dropped).toEqual([]);
      doc = result.doc;
    }
    expect(doc.nodes.side!.children).toHaveLength(2);
    expect(treeProblems(doc)).toEqual([]);
  });
  it("offers the sizes people ask for", () => {
    const sizes = ARTBOARDS.map((size) => `${size.width}x${size.height}`);
    expect(sizes).toEqual(expect.arrayContaining(["1440x900", "1280x800", "768x1024", "390x844", "1200x630"]));
    expect(new Set(sizes).size).toBe(sizes.length);
  });
  it.each([["Avatar", "Badge"], ["Pricing Card", "Form Card"], ["Input", "Button"]])("puts one block after another: %s, then %s", (first, second) => {
    let doc = sampleDoc();
    let anchor = "side";
    for (const name of [first, second]) {
      const result = applyLayerPatches(doc, insertOps(doc, "page-1", placeFor(doc, anchor, false), BLOCKS.find((block) => block.name === name)!));
      doc = result.doc;
      anchor = result.created[0]!;
    }
    expect(doc.nodes.side!.children).toHaveLength(2);
    expect(doc.nodes.side!.children[1]).toBe(anchor);
  });
  it("makes an artboard when there is no place", () => {
    const doc = sampleDoc();
    const { doc: next, created } = applyLayerPatches(doc, insertOps(doc, "page-1", null, { node: BLOCKS[0]!.node, name: "Hero", wide: true }));
    expect(next.frames[created[0]!]).toMatchObject({ width: 1280 });
    expect(next.nodes[next.nodes[created[0]!]!.children[0]!]!.name).toBe("Hero");
  });
});

describe("the place of a new layer", () => {
  const doc = sampleDoc();
  it("goes into a box, or after a layer that cannot hold it", () => {
    expect(placeFor(doc, "side", false)).toEqual({ parentId: "side", index: 0 });
    expect(placeFor(doc, "row", false)).toEqual({ parentId: "hero", index: 2 });
    expect(placeFor(doc, "a", false)).toEqual({ parentId: "row", index: 1 });
    expect(placeFor(doc, "title", false)).toEqual({ parentId: "hero", index: 1 });
  });
  it("puts a section after the part of the artboard that holds the selection", () => {
    expect(placeFor(doc, "b", true)).toEqual({ parentId: "hero", index: 2 });
    expect(placeFor(doc, "title", true)).toEqual({ parentId: "hero", index: 1 });
    expect(placeFor(doc, "hero", true)).toEqual({ parentId: "hero", index: 2 });
  });
  it("finds no place in a locked artboard or, for a section, in a row", () => {
    expect(placeFor(apply(doc, [{ op: "toggle", nodeId: "hero", locked: true }]), "a", false)).toBeNull();
    expect(placeFor(apply(doc, [{ op: "update_style", nodeId: "hero", styles: { display: "flex" } }]), "a", true)).toBeNull();
    expect(placeFor(doc, null, false)).toBeNull();
  });
  it("grows an artboard only by what was added", () => {
    expect(grownHeight(800, 500, 700)).toBe(800);
    expect(grownHeight(800, 700, 1000)).toBe(1000);
    expect(grownHeight(800, 1200, 1300)).toBe(900);
    expect(grownHeight(800, 1200, 1200)).toBe(800);
  });
});

describe("pasted HTML", () => {
  it("reads JSX whose values are written out, and says where only the program knows one", () => {
    const report = previewImport('export function Card() {\n  return (\n    <section className="p-4" style={{ color: "red" }} onClick={() => go()}>\n      <h2>Hi</h2>\n      <br />\n    </section>\n  );\n}', { width: 390 });
    expect(report).toMatchObject({ layers: 3, dropped: [], note: null, root: { tag: "section", styles: { color: "red", "padding-top": "16px" } } });
    expect(previewImport("<div>\n  <p className=\"a\">{name}</p>\n</div>")).toMatchObject({ root: null, layers: 0, note: expect.stringContaining("only the running program knows"), values: { line: 2, part: "{name}" } });
    expect(previewImport("<Card className=\"a\" />")).toMatchObject({ root: null, note: expect.stringContaining("is a component"), values: { part: "<Card>" } });
    expect(previewImport("<p tabIndex={1}>open")).toMatchObject({ root: null, note: expect.stringContaining("cannot be read"), values: { line: 1 } });
    expect(previewImport("const A = () => <p/>;\nconst B = () => <b/>;")).toMatchObject({ root: null, note: expect.stringContaining("second piece"), values: { line: 2 } });
    // HTML with a word of JSX in it stays what it is.
    expect(previewImport('<div className="p-4">Hi<br>there</div>', { width: 390 })).toMatchObject({ note: null, root: { tag: "div", styles: { "padding-top": "16px" } } });
    expect(previewImport('<section className="p-4">A</section>\n<!-- two -->\n<section className="p-4">B</section>')).toMatchObject({ note: null, layers: 3 });
    for (const [source, words] of [['(<a href="#x">docs</a>) Install it<br>and run', "Install it"], ["Home => <b>Products</b> => Shoes", "Shoes"], ['<pre><code>String[] a = {"x"};</code></pre>', '{"x"}'], ['<div className="p-4">Hello {{ name }}</div>', "{{ name }}"]] as const) expect([source, JSON.stringify(previewImport(source).root).replaceAll('\\"', '"').includes(words)]).toEqual([source, true]);
    for (const head of ["<script>document.documentElement.className='js'</script>", "<script>var a={b:1}</script>", "<style>.a{/* x */color:red}</style>"]) expect(previewImport(`<html><head>${head}</head><body><p>Hi</p></body></html>`).layers).toBeGreaterThan(0);
    // Braces in HTML are only words.
    expect(previewImport("<p>{{ name }}</p>")).toMatchObject({ root: { tag: "p", text: "{{ name }}" }, note: null });
  });
  it("takes the body of a whole page and keeps its styles", () => {
    const { root, dropped } = previewImport('<!doctype html><html><head><title>x</title></head><body style="color: red"><p>Hi</p></body></html>');
    expect(root).toMatchObject({ tag: "div", styles: { color: "red" }, children: [{ tag: "p", text: "Hi" }] });
    expect(dropped.join()).toMatch(/title/);
    expect(previewImport("<html><head><style>p{}</style></head><p>Hi</p></html>")).toMatchObject({ layers: 1, dropped: [expect.stringMatching(/style/)] });
  });
  it("counts layers and names what goes", () => {
    const report = previewImport('<div onclick="x()"><p>Hi</p><script>alert(1)</script></div>');
    expect(report.layers).toBe(2);
    expect(report.dropped.join()).toMatch(/script/);
    expect(report.dropped.join()).toMatch(/onclick/);
  });
  it("has nothing to insert for blank, plain or fully removed code", () => {
    for (const source of ["", "   ", "just words", "<script>1</script>"]) expect(previewImport(source).root, source).toBeNull();
  });
  it("resolves utilities at the target width, respects inline CSS and reports unsupported classes", () => {
    expect(previewImport('<div class="p-4 md:p-6 unknown">Hi</div>', { width: 390 })).toMatchObject({
      root: { styles: { "padding-top": "16px" } }, dropped: ["class unknown: not supported"],
    });
    expect(previewImport('<div class="p-4" style="padding: 4px">Hi</div>').root?.styles?.["padding-top"]).toBe("4px");
  });
});
