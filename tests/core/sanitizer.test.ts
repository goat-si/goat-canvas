import { describe, expect, it } from "vitest";
import { exportInlineHtml, exportReactTailwind } from "../../src/core/codegen.ts";
import { rejectCssValue, sanitizeStyles } from "../../src/core/css.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { type CleanNode, sanitizeAttrs, sanitizeInput, scopeValue } from "../../src/core/sanitizer.ts";
import { parseFrame, serializeFrame } from "../../src/core/records.ts";
import { sampleDoc } from "../helpers.ts";

const PIXEL = "data:image/png;base64,iVBORw0KGgo=";
const clean = (html: string) => {
  const dropped: string[] = [];
  return { nodes: sanitizeInput({ html }, dropped), dropped };
};
const flat = (nodes: CleanNode[]): CleanNode[] => nodes.flatMap((node) => [node, ...flat(node.children)]);

describe("sanitizer", () => {
  it("removes active content and names every removal", () => {
    const { nodes, dropped } = clean(`
      <div onclick="alert(1)" style="background:url(https://evil.example/x.png);color:red">
        <script>alert(2)</script><iframe src="https://evil.example"></iframe><style>*{color:red}</style>
        <a href="java&#10;script:alert(3)">link</a><a href=" JaVaScRiPt:alert(4)">link</a>
        <img src="https://evil.example/t.gif" onerror="alert(5)"><img src="${PIXEL}">
        <my-element>text</my-element>
      </div>`);
    const all = flat(nodes);
    expect(all.map((node) => node.tag)).toEqual(["div", "a", "a", "img", "img", "div"]);
    expect(JSON.stringify(nodes)).not.toMatch(/alert|evil|onclick|onerror/i);
    expect(all[0]!.styles).toEqual({ color: "red" });
    expect(all[4]!.attrs.src).toBe(PIXEL);
    for (const part of ["onclick", "url()", "<script>", "<iframe>", "<style>", "attribute href", "attribute src", "onerror", "<my-element>"]) {
      expect(dropped.join("\n")).toContain(part);
    }
    expect(dropped.filter((line) => line.includes("href"))).toHaveLength(2);
  });

  it("refuses every way a CSS value can reach the network or leave its declaration", () => {
    const bad = [
      "url(https://evil.example/x)", "URL( 'http://evil.example' )", "url(//evil.example/x)", 'image-set("https://evil.example/x" 1x)',
      '-webkit-image-set("https://evil.example/x" 1x)', 'src("https://evil.example/x")', "u\\72l(https://evil.example)", "url/**/(https://evil.example)",
      "expression(alert(1))", "red; background: blue", "red } body {", "var(--host)", "env(x)", "attr(data-x type(<url>))", "url(data:image/svg+xml;base64,PHN2Zz4=)",
      "url(data:text/html;base64,PHN2Zz4=)", `url(${PIXEL}), url(https://evil.example/x)`, "red\u0000", '"open', "calc(1px", "@import x", "red !important",
      "cross-fade(url(https://evil.example/x), red)", "element(#a)", '"a\n;color:red"',
    ];
    for (const value of bad) expect(rejectCssValue(value), value).not.toBeNull();
    for (const value of ["rgb(1 2 3 / 50%)", "calc(100% - (2 * 8px))", `url("${PIXEL}")`, "url(#grad)", "linear-gradient(90deg, #fff 0%, oklch(60% 0.1 20) 100%)", '"SF Pro", sans-serif', "0 1px 2px rgba(0,0,0,.1), inset 0 0 0 1px #000"]) {
      expect(rejectCssValue(value), value).toBeNull();
    }
    const dropped: string[] = [];
    expect(sanitizeStyles({ position: "fixed", behavior: "x", "--host": "1", backgroundColor: "#fff", padding: 12 }, dropped, "x")).toEqual({
      "background-color": "#fff", "padding-top": "12px", "padding-right": "12px", "padding-bottom": "12px", "padding-left": "12px",
    });
    expect(dropped).toHaveLength(3);
  });

  it("holds drawings to the same rules and scopes their IDs", () => {
    const { nodes, dropped } = clean(`<svg viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs>
      <rect fill="url(#g)" width="10" height="10"/><rect fill="url(https://evil.example/#x)"/><use href="https://evil.example/s.svg#a"/>
      <set attributeName="href" to="javascript:alert(1)"/><animate attributeName="fill"/><foreignObject><p>x</p></foreignObject><image href="https://evil.example/a.png"/></svg>`);
    const all = flat(nodes);
    expect(all.map((node) => node.tag)).toEqual(["svg", "defs", "linearGradient", "stop", "rect", "rect", "use"]);
    expect(all[0]!.attrs.viewBox).toBe("0 0 10 10");
    expect(JSON.stringify(nodes)).not.toMatch(/evil|javascript/);
    for (const part of ["attribute fill", "attribute href", "<set>", "<animate>", "<foreignobject>", "<image>"]) expect(dropped.join("\n").toLowerCase()).toContain(part);
    expect(scopeValue("id", "g", "hero")).toBe("hero-g");
    expect(scopeValue("fill", "url(#g)", "hero")).toBe("url(#hero-g)");
    expect(scopeValue("href", "#g", "hero")).toBe("#hero-g");
    expect(scopeValue("href", "https://x.example/#g", "hero")).toBe("https://x.example/#g");
  });

  it("keeps ordinary links for export and refuses other schemes", () => {
    const dropped: string[] = [];
    expect(sanitizeAttrs("a", { href: "https://example.com/a", target: "_blank", ping: "https://evil.example" }, dropped, "a")).toEqual({ href: "https://example.com/a" });
    expect(sanitizeAttrs("a", { href: "data:text/html,x" }, dropped, "a")).toEqual({});
    expect(sanitizeAttrs("a", { href: "\u0001java\tscript:x" }, dropped, "a")).toEqual({});
    expect(dropped).toHaveLength(4);
  });

  it("lets no text break out of an exported style, attribute or class", () => {
    const { doc, created } = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "row", node: { tag: "p", text: "x\u0000\ud800", attrs: { title: 'a"b\u0001<c>' }, styles: {
      "font-family": '"a\n;background-image:url(https://evil.example/x.png);position:fixed;color:"', display: "constructor", color: "red\n",
    } } }]);
    const node = doc.nodes[created[0]!]!;
    expect(node.styles["font-family"] ?? "").not.toMatch(/[\n\r\f]/);
    expect(node.styles.color).toBe("red");
    expect(node.text).toBe("x\ufffd");
    expect(node.attrs.title).toBe('a"b<c>');
    expect(exportInlineHtml(doc, node.id)).not.toMatch(/\n;background/);
    expect(exportReactTailwind(doc, node.id)).not.toContain("native code");
  });

  it("reads hostile markup without an exception and in reasonable time", () => {
    expect(() => clean("<constructor>x</constructor><toString>&constructor;</toString>")).not.toThrow();
    const deep = clean("<b>".repeat(20_000));
    expect(deep.dropped.join()).toContain("nested too deep");
    const start = performance.now();
    clean("<style></style>".repeat(120_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("keeps a large embedded image whole, on insert, on update and when a stored artboard is read again", () => {
    const image = (size: number) => `data:image/png;base64,${"iVBOR".repeat(size / 5)}`;
    const first = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "row", node: { id: "pic", tag: "img", attrs: { src: image(60_000) } } }]);
    expect(first.doc.nodes.pic!.attrs.src).toBe(image(60_000));
    const { doc, dropped } = applyLayerPatches(first.doc, [{ op: "update_attrs", nodeId: "pic", attrs: { src: image(180_000) } }]);
    expect(doc.nodes.pic!.attrs.src).toBe(image(180_000));
    expect([...first.dropped, ...dropped]).toEqual([]);
    expect(parseFrame(serializeFrame(doc, "hero")!)!.nodes.pic!.attrs.src).toBe(image(180_000));
  });

  it("says so when text or an attribute is too long, and never cuts one in silence", () => {
    const { doc, dropped } = applyLayerPatches(sampleDoc(), [
      { op: "insert", parentId: "row", node: { id: "long", tag: "p", text: "t".repeat(30_000), attrs: { title: "x".repeat(30_000), "data-ok": "y" } } },
      { op: "update_text", nodeId: "title", text: "u".repeat(30_000) },
    ]);
    expect(doc.nodes.long!.attrs).toEqual({ "data-ok": "y" });
    expect(dropped.filter((line) => line.includes("title")).join()).toContain("too long");
    expect(dropped.filter((line) => /^text .*20000/.test(line))).toHaveLength(2);
  });
});
