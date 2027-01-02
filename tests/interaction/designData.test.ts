// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { sanitizeInput } from "../../src/core/sanitizer.ts";
import type { LayerTreeInput } from "../../src/core/types.ts";
import { pasteInto } from "../../src/interaction/clipboard.ts";
import { readDesignData, readSvgSource } from "../../src/interaction/designData.ts";
import { Editor } from "../../src/state/editor.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

const clip = (parts: Record<string, string>, files: File[] = []) =>
  ({ types: Object.keys(parts), files, getData: (type: string) => parts[type] ?? "" }) as unknown as DataTransfer;
const json = (value: unknown) => clip({ "text/plain": JSON.stringify(value) });

const black = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
const white = { type: "SOLID", color: { r: 1, g: 1, b: 1 } };
/** A card in the form that a design file's own interface gives: absolute boxes, and text styles in an object. */
const CARD = {
  type: "FRAME", name: "Card", absoluteBoundingBox: { x: 100, y: 200, width: 320, height: 180 }, clipsContent: true,
  fills: [white], strokes: [{ ...black, opacity: 0.1 }], strokeWeight: 1, cornerRadius: 12,
  effects: [{ type: "DROP_SHADOW", color: { r: 0, g: 0, b: 0, a: 0.2 }, offset: { x: 0, y: 4 }, radius: 12 }, { type: "INNER_SHADOW", visible: false, color: { r: 1, g: 0, b: 0 }, radius: 3 }],
  layoutMode: "VERTICAL", itemSpacing: 8, paddingTop: 16, paddingLeft: 20, paddingRight: 20, primaryAxisAlignItems: "CENTER", counterAxisAlignItems: "MIN",
  children: [
    { type: "TEXT", name: "Title", characters: "Weekly report", absoluteBoundingBox: { x: 120, y: 216, width: 140, height: 28 }, fills: [black], style: { fontFamily: "Inter", fontWeight: 700, fontSize: 20, lineHeightPx: 28, letterSpacing: -0.2, textAutoResize: "WIDTH_AND_HEIGHT" } },
    { type: "RECTANGLE", name: "Bar", absoluteBoundingBox: { x: 120, y: 252, width: 280, height: 6 }, layoutSizingHorizontal: "FILL", fills: [{ type: "GRADIENT_LINEAR", gradientHandlePositions: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }], gradientStops: [{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, { position: 1, color: { r: 0, g: 0, b: 1, a: 0.5 } }] }] },
    { type: "ELLIPSE", name: "Dot", layoutPositioning: "ABSOLUTE", absoluteBoundingBox: { x: 396, y: 212, width: 12, height: 12 }, fills: [black] },
  ],
};

const rows = (root: LayerTreeInput): LayerTreeInput[] => [root, ...(root.children ?? []).flatMap((child) => rows(child as LayerTreeInput))];
const byName = (root: LayerTreeInput, name: string) => rows(root).find((layer) => layer.name === name)!;
const only = (value: unknown) => {
  const found = readDesignData(json(value))!;
  expect(found.nodes).toHaveLength(1);
  return { root: found.nodes[0]!, dropped: found.dropped };
};

describe("a tree of design nodes", () => {
  it("keeps layout, paint, type and shadows, and passes the sanitizer whole", () => {
    const { root, dropped } = only(CARD);
    expect(dropped).toEqual([]);
    expect(root).toMatchObject({ tag: "div", name: "Card", styles: {
      position: "relative", width: 320, height: 180, overflow: "hidden", display: "flex", "flex-direction": "column", gap: 8, "justify-content": "center", "align-items": "flex-start",
      "padding-top": 16, "padding-left": 20, "background-color": "#ffffff", "border-width": "1px", "border-style": "solid", "border-color": "rgba(0, 0, 0, 0.1)", "border-radius": 12, "box-shadow": "0px 4px 12px 0px rgba(0, 0, 0, 0.2)",
    } });
    expect(byName(root, "Title")).toMatchObject({ tag: "p", text: "Weekly report", styles: { "font-family": '"Inter", sans-serif', "font-size": 20, "font-weight": "700", "line-height": "28px", "letter-spacing": "-0.2px", color: "#000000", "white-space": "pre" } });
    const bar = byName(root, "Bar").styles!;
    expect(bar["background-image"]).toBe("linear-gradient(90deg, #ff0000 0%, rgba(0, 0, 255, 0.5) 100%)");
    expect([bar["align-self"], bar.width, bar.height]).toEqual(["stretch", undefined, 6]);
    expect(byName(root, "Dot").styles).toMatchObject({ position: "absolute", left: 296, top: 12, "border-radius": "50%" });
    const removed: string[] = [];
    expect(sanitizeInput(root, removed)).toHaveLength(1);
    expect(removed).toEqual([]);
  });

  it("reads relative places, where the children of a group count from the parent of the group", () => {
    const { root } = only({ nodes: [{ type: "FRAME", name: "Board", x: 900, y: 900, width: 200, height: 100, children: [
      { type: "GROUP", name: "Pair", x: 20, y: 10, width: 60, height: 20, children: [{ type: "RECTANGLE", name: "Inner", x: 50, y: 10, width: 30, height: 20, rotation: 90, topLeftRadius: 4, topRightRadius: 0, bottomRightRadius: 0, bottomLeftRadius: 4 }] },
      { type: "TEXT", name: "Label", x: 0, y: 40, width: 80, height: 20, visible: false, characters: "Name", fontName: { family: "Noto Sans KR", style: "Semi Bold Italic" }, lineHeight: { unit: "PERCENT", value: 140 }, letterSpacing: { unit: "PERCENT", value: -2 } },
    ] }] });
    expect(byName(root, "Pair").styles).toMatchObject({ left: 20, top: 10 });
    expect(byName(root, "Inner").styles).toMatchObject({ left: 30, top: 0, transform: "rotate(-90deg)", "border-radius": "4px 0px 0px 4px" });
    expect(byName(root, "Label")).toMatchObject({ hidden: true, styles: { "font-weight": "600", "font-style": "italic", "line-height": "1.4", "letter-spacing": "-0.02em" } });
  });

  it("holds several nodes together at the distance they had, and draws outlines", () => {
    const { root, dropped } = only([
      { type: "VECTOR", name: "Check", x: 10, y: 10, width: 16, height: 16, strokes: [black], strokeWeight: 2, vectorPaths: [{ windingRule: "NONE", data: "M 2 8 L 6 12 L 14 4" }] },
      { type: "STAR", name: "Star", x: 50, y: 30, width: 20, height: 20, fills: [black] },
      { type: "RECTANGLE", name: "Photo", x: 50, y: 60, width: 20, height: 20, fills: [{ type: "IMAGE", imageHash: "abc" }] },
    ]);
    expect(root).toMatchObject({ name: "Pasted design", styles: { width: 60, height: 70 } });
    expect(byName(root, "Check")).toMatchObject({ tag: "svg", attrs: { viewBox: "0 0 16 16" }, children: [{ tag: "path", attrs: { d: "M 2 8 L 6 12 L 14 4", stroke: "#000000", "stroke-width": "2" } }] });
    expect(byName(root, "Star").styles).toMatchObject({ left: 40, top: 20 });
    expect(dropped).toEqual([expect.stringContaining('"Star"'), expect.stringContaining('"Photo"')]);
  });

  it("stacks several fills the right way up", () => {
    const fills = (...list: unknown[]) => only({ type: "RECTANGLE", width: 10, height: 10, fills: list }).root.styles!;
    expect(fills(white, { ...black, opacity: 0.5 })).toMatchObject({ "background-color": "#ffffff", "background-image": "linear-gradient(rgba(0, 0, 0, 0.5), rgba(0, 0, 0, 0.5))" });
    expect(fills(white, black)).toMatchObject({ "background-color": "#000000" });
    expect(fills(white, black)).not.toHaveProperty("background-image");
    expect(fills({ ...white, visible: false })).not.toHaveProperty("background-color");
  });
});

describe("a flat list of drawn shapes", () => {
  it("turns shapes, lines and text into layers", () => {
    const shape = (type: string, more: object) => ({ type, x: 0, y: 0, width: 100, height: 40, strokeColor: "#1e1e1e", backgroundColor: "transparent", strokeWidth: 2, strokeStyle: "solid", opacity: 100, angle: 0, ...more });
    const { root, dropped } = only({ type: "shapes/clipboard", elements: [
      shape("rectangle", { x: -50, y: -20, backgroundColor: "#ffc9c9", roundness: { type: 3 }, strokeStyle: "dashed" }),
      shape("diamond", { x: 100, backgroundColor: "#b2f2bb", opacity: 50 }),
      shape("arrow", { x: 50, y: 100, width: 60, height: 0, points: [[0, 0], [-60, 0]], endArrowhead: "arrow" }),
      shape("text", { x: 10, y: 10, text: "Start\nhere", fontSize: 20, lineHeight: 1.25, textAlign: "center" }),
      shape("rectangle", { isDeleted: true }),
    ] });
    expect(dropped).toEqual([]);
    expect(root.children).toHaveLength(4);
    expect(root.styles).toMatchObject({ width: 250, height: 120 });
    expect(byName(root, "Rectangle").styles).toMatchObject({ left: 0, top: 0, "background-color": "#ffc9c9", "border-style": "dashed", "border-radius": 10 });
    expect(byName(root, "Diamond")).toMatchObject({ tag: "svg", styles: { opacity: "0.5" }, children: [{ attrs: { d: "M50 0L100 20L50 40L0 20Z", fill: "#b2f2bb" } }] });
    const arrow = byName(root, "Arrow");
    expect(arrow.styles).toMatchObject({ left: 40, top: 120, width: 60, height: 1 });
    expect((arrow.children![0] as LayerTreeInput).attrs!.d).toMatch(/^M60 0L0 0M18\.\d+ .*L0 0L18\.\d+ /);
    expect(byName(root, "Start here")?.text ?? byName(root, "Start\nhere").text).toBe("Start\nhere");
    const removed: string[] = [];
    sanitizeInput(root, removed);
    expect(removed).toEqual([]);
  });
});

describe("data that is not design data, or wants to do harm", () => {
  it("leaves everything else alone", () => {
    for (const value of [{}, [], null, 3, { type: "FRAME" }, { elements: [] }, { elements: [{ type: "rectangle" }] }, [{ type: "text", value: "a" }], { nodes: [{ id: 1 }] }, { name: "app", version: "1.0.0" }, [{ type: "rectangle", x: 0, y: 0, width: 1, height: 1 }, { type: "invoice" }]]) {
      expect(readDesignData(json(value)), JSON.stringify(value)).toBeNull();
    }
    expect(readDesignData(clip({ "text/plain": "{ not json" }))).toBeNull();
    expect(readDesignData(clip({ "text/plain": `[${" ".repeat(2_000_001)}]` }))).toBeNull();
  });

  it("drops code, addresses and wrong types on the way", () => {
    const found = readDesignData(json({ type: "FRAME", name: { toString: "x" }, width: 100, height: 100, cornerRadius: "url(https://example.com)", opacity: {}, children: [
      { type: "TEXT", width: 10, height: 10, characters: "<img src=x onerror=alert(1)>", style: { fontFamily: 'x"; background: url(https://example.com/a)', fontSize: "9px" } },
      { type: "VECTOR", width: 10, height: 10, fills: [black], fillGeometry: [{ path: 'M0 0"/><script>alert(1)</script>' }] },
      null, 7, { type: "SCRIPT", width: 1, height: 1 },
    ] }))!;
    const editor = new Editor(sampleDoc());
    editor.select(["side"]);
    expect(pasteInto(editor, json({ elements: [{ type: "rectangle", x: 0, y: 0, width: 9, height: 9, strokeColor: "url(https://example.com/b)", backgroundColor: "red;position:fixed" }] }))).toBe(true);
    const stored = JSON.stringify([sanitizeInput(found.nodes[0]!, []), editor.state.doc.nodes]);
    expect(stored).not.toMatch(/example\.com|url\(|fixed|<script/);
    // Words stay words.
    expect(stored).toContain("<img src=x onerror=alert(1)>");
  });

  it("stays within the limits for deep and for large data", () => {
    let deep: object = { type: "RECTANGLE", width: 1, height: 1 };
    for (let i = 0; i < 400; i += 1) deep = { type: "FRAME", width: 1, height: 1, children: [deep] };
    expect(readDesignData(json(deep))!.dropped).toEqual(["layers that are nested too deep"]);
    const wide = readDesignData(json({ elements: Array.from({ length: 6000 }, (_, i) => ({ type: "ellipse", x: i, y: 0, width: 1, height: 1 })) }))!;
    const removed: string[] = [];
    expect(wide.dropped).toEqual(["too many layers"]);
    sanitizeInput(wide.nodes[0]!, removed);
    expect(removed).toEqual([]);
  });
});

describe("an SVG document", () => {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M2 2h20v20z" fill="#165abc"/></svg>';
  it("is found behind its XML lines and in its own clipboard type", () => {
    const head = '<?xml version="1.0" encoding="UTF-8"?>\n<!-- Made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n';
    expect(readSvgSource(clip({ "text/plain": head + SVG }))).toBe(SVG);
    expect(readSvgSource(clip({ "image/svg+xml": SVG, "text/plain": "Icon" }))).toBe(SVG);
    for (const other of ["Icon", "<p>an <svg></svg></p>", `${"<!--a-->".repeat(5000)}x`, "<!-- open", ""]) expect(readSvgSource(clip({ "text/plain": other }))).toBeNull();
  });

  it("is pasted as a drawing, also when a picture of it lies beside it", () => {
    const editor = new Editor(sampleDoc());
    editor.select(["side"]);
    const picture = new File([new Uint8Array([1, 2, 3])], "icon.png", { type: "image/png" });
    expect(pasteInto(editor, clip({ "image/svg+xml": `<?xml version="1.0"?>${SVG.replace("<path", '<script>alert(1)</script><path onclick="x()"')}` }, [picture]))).toBe(true);
    const drawing = editor.state.doc.nodes[editor.state.selection[0]!]!;
    expect(drawing).toMatchObject({ tag: "svg", parentId: "side", attrs: { viewBox: "0 0 24 24" } });
    expect(editor.state.doc.nodes[drawing.children[0]!]).toMatchObject({ tag: "path", attrs: { fill: "#165abc" } });
    expect(JSON.stringify(editor.state.doc.nodes)).not.toMatch(/script|onclick/);
  });
});

it("pastes a design into the selected artboard as one step that can be undone", () => {
  const editor = new Editor(sampleDoc());
  editor.select(["side"]);
  expect(pasteInto(editor, json({ document: CARD }))).toBe(true);
  const card = editor.state.doc.nodes[editor.state.selection[0]!]!;
  expect(card).toMatchObject({ name: "Card", parentId: "side" });
  expect(card.children).toHaveLength(3);
  expect(treeProblems(editor.state.doc)).toEqual([]);
  editor.undo();
  expect([editor.state.doc.nodes.side!.children, editor.state.doc.nodes[card.id]]).toEqual([[], undefined]);
  expect(pasteInto(editor, clip({ "text/plain": '{"note":"plain words"}' }))).toBe(true);
  expect(editor.state.doc.nodes[editor.state.selection[0]!]).toMatchObject({ tag: "p", text: '{"note":"plain words"}' });
});
