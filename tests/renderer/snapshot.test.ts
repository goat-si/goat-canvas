// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createDoc } from "../../src/core/pages.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { FrameRenderer } from "../../src/renderer/frameRenderer.ts";
import {
  copySnapshotToClipboard, dataUrlToBlob, exportFrameSvg, MAX_SIDE, snapshot,
} from "../../src/renderer/snapshot.ts";

function buildSnapshotDoc() {
  const base = createDoc("Export");
  const pageId = base.pages[0]!.id;
  const { doc } = applyLayerPatches(base, [
    {
      op: "insert",
      parentId: pageId,
      node: {
        id: "hero",
        tag: "section",
        name: "Hero",
        styles: { left: 0, top: 0, width: 400, height: 300, background: "#f8fafc", padding: 24 },
        children: [
          {
            id: "card",
            tag: "div",
            name: "Card",
            styles: {
              position: "absolute",
              left: 24,
              top: 24,
              width: 352,
              height: 160,
              background: "linear-gradient(90deg, rgb(20, 99, 230) 0%, #5a9bff 100%)",
              "border-radius": "16px 16px 4px 4px",
              "border-bottom": "2px solid #0b3b8c",
              overflow: "hidden",
            },
            children: [
              {
                id: "headline",
                tag: "h1",
                name: "Headline",
                text: "Ship <fast> & clean\nEvery single day",
                styles: { position: "absolute", left: 20, top: 20, width: 280, height: 64, color: "#ffffff", "font-size": 24, "font-weight": 700 },
              },
              {
                id: "icon",
                tag: "svg",
                name: "Checkmark",
                attrs: { viewBox: "0 0 24 24", fill: "none" },
                styles: { position: "absolute", left: 310, top: 20, width: 24, height: 24 },
                children: [
                  { id: "icon-path", tag: "path", name: "Path", attrs: { d: "M5 12l5 5L20 7", stroke: "#ffffff", "stroke-width": "2" } },
                ],
              },
            ],
          },
        ],
      },
    },
  ]);
  return doc;
}

describe("snapshot — high-DPI 1x/2x/3x PNG, backgrounds & clipboard helper", () => {
  it("renders token changes on reused layers and in exports, including after gesture restore", async () => {
    const { doc } = applyLayerPatches(buildSnapshotDoc(), [{ op: "update_style", nodeId: "card", styles: { "border-radius": "$round" } }]);
    const renderer = new FrameRenderer("hero");
    renderer.render({ ...doc, tokens: { round: "8px" } });
    const card = renderer.elementOf("card")!;
    expect(card.style.borderRadius).toBe("8px");
    const next = { ...doc, tokens: { round: "10px" } };
    renderer.render(next);
    expect(card.style.borderRadius).toBe("10px");
    renderer.preview("card", { "border-radius": "3px" });
    renderer.restore("card");
    expect(card.style.borderRadius).toBe("10px");
    expect(exportFrameSvg(next, "card").svg).toContain('rx="10.00"');
    let image = "";
    await snapshot(next, "card", 1, { rasterize: async (svg) => (image = svg) });
    expect(image).toMatch(/border-radius:\s*10px/);
    renderer.render(doc);
    expect(card.style.borderRadius).toBe("");
  });

  it("renders 1x, 2x, and 3x PNG dimensions with inline font fallback and validates MAX_SIDE", async () => {
    const doc = buildSnapshotDoc();
    let capturedSvg = "";
    const fakePng = "data:image/png;base64,iVBORw0KGgo=";
    const rasterize = vi.fn(async (svg: string, _w: number, _h: number) => {
      capturedSvg = svg;
      return fakePng;
    });

    for (const scale of [1, 2, 3] as const) {
      const result = await snapshot(doc, "hero", scale, { rasterize, fontFallback: "Inter, sans-serif" });
      expect(result).toEqual({ dataUrl: fakePng, width: 400 * scale, height: 300 * scale });
      expect(capturedSvg).toContain(`width="${400 * scale}" height="${300 * scale}"`);
      expect(capturedSvg).toContain("font-family:Inter, sans-serif");
    }

    // Sub-layer transparent export isolates target without parent backdrop leak.
    await snapshot(doc, "card", 2, { background: "transparent", rasterize });
    expect(capturedSvg).toContain("background:transparent");
    expect(capturedSvg).toContain("visibility: hidden");
    expect(capturedSvg).toContain("visibility: visible");

    // Enforces MAX_SIDE limit cleanly.
    const { doc: huge } = applyLayerPatches(doc, [
      { op: "update_style", nodeId: "hero", styles: { width: 4000, height: 300 } },
    ]);
    await expect(snapshot(huge, "hero", 3, { rasterize })).rejects.toThrow(String(MAX_SIDE));
  });

  it("converts data URLs to PNG Blobs and safely handles clipboard copy + fallback", async () => {
    const fakeSnap = { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 100, height: 100 };
    const blob = dataUrlToBlob(fakeSnap.dataUrl);
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBeGreaterThan(0);

    // Unsupported environment (no ClipboardItem) returns ok:false cleanly without throwing.
    vi.stubGlobal("ClipboardItem", undefined);
    try {
      const unsupported = await copySnapshotToClipboard(fakeSnap);
      expect(unsupported).toEqual({ ok: false, reason: "unsupported" });
    } finally {
      vi.unstubAllGlobals();
    }

    // Mocked ClipboardItem + navigator.clipboard.write succeeds with lazy Promise<Blob>, and rejects cleanly when denied.
    const write = vi.fn(async () => {});
    class FakeClipboardItem {
      readonly items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    Object.defineProperty(navigator, "clipboard", { value: { write }, configurable: true });
    try {
      const res = await copySnapshotToClipboard(Promise.resolve(fakeSnap));
      expect(res).toEqual({ ok: true });
      expect(write).toHaveBeenCalledTimes(1);

      write.mockRejectedValueOnce(new Error("NotAllowedError"));
      const denied = await copySnapshotToClipboard(fakeSnap);
      expect(denied).toEqual({ ok: false, reason: "NotAllowedError" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("exportFrameSvg — clean standalone vector SVG export", () => {
  it("exports clean vector SVG without foreignObject, preserving gradients, per-corner paths, single-side borders, text escaping & nested icons", () => {
    const doc = buildSnapshotDoc();
    const { svg, width, height } = exportFrameSvg(doc, "hero");

    expect(width).toBe(400);
    expect(height).toBe(300);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">')).toBe(true);
    expect(svg).not.toContain("<foreignObject");
    // Linear gradient in <defs>
    expect(svg).toContain("<linearGradient ");
    // Per-corner rounded rect path ("16px 16px 4px 4px")
    expect(svg).toContain("<path d=\"M");
    // Single-side border-bottom emitted as <line>
    expect(svg).toContain("<line ");
    expect(svg).toContain("#0b3b8c");
    // Escaped multi-line text with <tspan>
    expect(svg).toContain("Ship &lt;fast&gt; &amp; clean");
    expect(svg).toContain("Every single day");
    expect(svg).toContain("<tspan ");
    // Native nested SVG icon preserved as vector primitives
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('d="M5 12l5 5L20 7"');
    // Overflow clipPath
    expect(svg).toContain("<clipPath ");
  });

  it("supports transparent background mode on standalone SVG export", () => {
    const doc = buildSnapshotDoc();
    const artboardSvg = exportFrameSvg(doc, "hero", { background: "artboard" }).svg;
    const transparentSvg = exportFrameSvg(doc, "hero", { background: "transparent" }).svg;
    expect(artboardSvg).toContain('fill="#f8fafc"');
    expect(transparentSvg).not.toContain('fill="#f8fafc"');
  });
});
