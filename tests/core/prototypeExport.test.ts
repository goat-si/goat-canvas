import { presentationOrder } from "../../src/core/prototype.ts";
import { describe, expect, it } from "vitest";
import { createDoc } from "../../src/core/pages.ts";
import { exportPrototypeHtml } from "../../src/core/prototypeExport.ts";
import type { CanvasDoc, LayerNode } from "../../src/core/types.ts";
import { apply, sampleDoc } from "../helpers.ts";

function change(doc: CanvasDoc, id: string, fields: Partial<LayerNode>): CanvasDoc {
  return { ...doc, nodes: { ...doc.nodes, [id]: { ...doc.nodes[id]!, ...fields } } };
}

const exportPage = (doc: CanvasDoc) => exportPrototypeHtml(doc, "page-1");
const data = (html: string) => html.split('<script type="application/json" id="slides">')[1]!.split("</script>")[0]!;

describe("offline prototype", () => {
  it("refuses empty or unknown pages", () => {
    expect(() => exportPage(createDoc())).toThrow(/visible artboards/);
    expect(() => exportPrototypeHtml(sampleDoc(), "missing")).toThrow(/visible artboards/);
  });

  it("keeps text in inert JSON and grants script and styles only to the fixed player", () => {
    const text = '</script><script>window.changed=1</script><!-- &\\ " 한글';
    const html = exportPage(change(change(sampleDoc(), "title", { text }), "hero", { name: text }));
    expect(data(html)).not.toContain("<");
    const [slide] = JSON.parse(data(html));
    expect(slide.name).toBe(text);
    expect(slide.layers[1].text).toBe(text);
    const nonce = /script-src 'nonce-([^']+)'/.exec(html)![1];
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("img-src data:");
    expect(html).toContain("base-uri 'none'");
    expect(html).not.toContain("unsafe-inline");
    expect(html).toContain('<script nonce="' + nonce + '">');
    expect(html).toContain('<style nonce="' + nonce + '">');
    const player = (source: string) => source.split(/<script nonce="[^"]+">/)[1]!;
    expect(player(html)).toEqual(player(exportPage(sampleDoc())));
    expect(player(html)).not.toContain("window.changed");
  });

  it("revalidates synced tags, attributes, styles and tokens and strips navigation and forged controls", () => {
    const doc = change(change(sampleDoc(), "b", { tag: "script", text: "arbitrary()" }), "a", {
      tag: "a", text: "Open", attrs: {
        href: "https://example.invalid", id: "slides", class: "hotspot", "data-link-hotspot": "", "aria-label": "spoof",
        onclick: "arbitrary()", "data-target": "1", src: "//example.invalid", style: "position:fixed",
      },
      styles: {
        position: "fixed", cursor: "pointer", transition: "all", "pointer-events": "auto", color: "$ink",
        "background-image": "url(https://example.invalid)", "mask-image": 'image-set("https://example.invalid" 1x)',
        "font-size": "12px; color:red", filter: "url(data:image/svg+xml;base64,AAAA)", fill: "$bad",
      },
    });
    const raw = data(exportPage({ ...doc, tokens: { ink: "#223344", bad: "url(https://example.invalid)" } }));
    expect(raw).not.toMatch(/arbitrary|example\.invalid|spoof|hotspot|slides|data-target|fixed|pointer|transition|svg\+xml|12px/);
    expect(JSON.parse(raw)[0].layers.at(-1)).toMatchObject({ text: "Open", styles: { color: "#223344" }, attrs: {} });
  });

  it("omits hidden subtrees, malformed references, missing, self and cross-page links, and non-page records", () => {
    let doc = change(sampleDoc(), "row", { hidden: true, linkToArtboardId: "side" });
    doc = change(doc, "title", { linkToArtboardId: "missing" });
    doc = change(doc, "hero", { linkToArtboardId: "hero", children: ["title", "row", "side", "hero", "constructor"] });
    const local = data(exportPage(doc));
    expect(local).not.toMatch(/First|Second|destination/);
    expect(JSON.parse(local).map((slide: { name: string }) => slide.name)).toEqual(["Hero", "Side"]);
    doc = change(doc, "title", { linkToArtboardId: "side" });
    expect(data(exportPage(change(doc, "side", { hidden: true })))).not.toMatch(/Side|destination/);
    const moved = { ...doc.frames.side!, pageId: "page-2" };
    const cross = { ...doc, frames: { ...doc.frames, side: moved }, pages: [...doc.pages, { id: "page-2", name: "Other", frameIds: ["side"] }] };
    expect(data(exportPage(cross))).not.toMatch(/Side|destination|Other/);
    expect(data(exportPage({ ...doc, frames: { ...doc.frames, side: { ...moved, pageId: "page-1", width: Infinity } } }))).not.toMatch(/Side|destination/);
  });

  it("retains scoped SVG references, embedded images and validated numeric destinations", () => {
    const src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    const doc = apply(sampleDoc(), [
      { op: "insert", parentId: "hero", node: { tag: "img", attrs: { src }, styles: { backgroundImage: 'linear-gradient(red,blue), url("' + src + '")' } } },
      { op: "insert", parentId: "hero", node: { tag: "svg", children: [
        { tag: "path", attrs: { id: "mark", d: "M1 2", fill: "URL(#ink)" } },
        { tag: "use", attrs: { href: "#mark", stroke: "url(#ink)" } },
      ] } },
      { op: "set_link", nodeId: "title", linkToArtboardId: "side", transition: "slide" },
    ]);
    const raw = data(exportPage(change(doc, "a", { linkToArtboardId: "side", transition: "bad" as never })));
    expect(raw).toContain("#p0-mark");
    expect(raw).toContain("url(#p0-ink)");
    expect(raw).not.toContain("URL(#ink)");
    expect(raw.split(src)).toHaveLength(3);
    expect(raw).toContain("linear-gradient(red,blue)");
    const [slide] = JSON.parse(raw);
    expect(slide.layers[1]).toMatchObject({ destination: 1, transition: "slide" });
    expect(slide.layers[3]).toMatchObject({ destination: 1, transition: "instant" });
  });

  it("discards mislabeled, non-raster or external resources in both images and paint", () => {
    for (const src of ["https://example.invalid/p.png", "data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')]) {
      const doc = change(sampleDoc(), "a", { tag: "img", attrs: { src }, styles: { backgroundImage: "url(" + src + ")" } });
      expect(data(exportPage(doc))).not.toContain(src);
    }
    const doc = change(sampleDoc(), "a", { tag: "use", attrs: { href: "https://example.invalid/a.svg#shape", filter: "url(//example.invalid/f)" } });
    expect(data(exportPage(doc))).not.toContain("example.invalid");
  });
});

it.each<Record<string, string>>([
  { opacity: "0%" }, { opacity: "0.0" }, { opacity: "$amount" }, { display: "NONE" }, { opacity: "-0.25" },
  { opacity: "calc(1 - 1)" }, { opacity: "calc(100% - 100%)" }, { opacity: "min(0, 1)" },
])("excludes invisible destinations and their contents in both preview and offline output (%j)", (styles) => {
  const base = apply({ ...sampleDoc(), tokens: { amount: "0" } }, [
    { op: "insert", parentId: "side", node: { tag: "p", text: "Invisible content" } },
    { op: "set_link", nodeId: "title", linkToArtboardId: "side" },
    { op: "update_style", nodeId: "side", styles },
    { op: "update_style", nodeId: "row", styles },
  ]);
  expect(presentationOrder(base, "page-1")).toEqual(["hero"]);
  expect(exportPage(base)).not.toContain("Invisible content");
  expect(data(exportPage(base))).not.toMatch(/Side|destination|First|Second/);
});

it.each(["calc(1 - 0.5)", "calc(75% - 25%)", "clamp(0, 0.5, 1)", "max(0.3, 0)"])("keeps visible calculated opacity %s", (opacity) => {
  const doc = apply(sampleDoc(), [{ op: "update_style", nodeId: "side", styles: { opacity } }]);
  expect(presentationOrder(doc, "page-1")).toEqual(["hero", "side"]);
  expect(JSON.parse(data(exportPage(doc)))[1].name).toBe("Side");
});
