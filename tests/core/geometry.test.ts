import { describe, expect, it } from "vitest";
import { alignLayerPatches, type AlignMode, computeSnapGuides, layerRect, type Rect, wrapInAutoLayoutPatches } from "../../src/core/geometry.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasDoc, StyleInput } from "../../src/core/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
const FRAME = rect(0, 0, 800, 600);

/** Artboard `board` at 100, 50 with absolute boxes. */
function board(boxes: Record<string, readonly [number, number, number, number, StyleInput?]>): CanvasDoc {
  return apply(sampleDoc(), [{
    op: "insert", parentId: "page-1", node: {
      id: "board", tag: "div", styles: { left: 100, top: 50, width: 800, height: 600 },
      children: Object.entries(boxes).map(([id, [left, top, width, height, more]]) => ({ id, tag: "div", styles: { position: "absolute", left, top, width, height, ...more } })),
    },
  }]);
}
const place = (doc: CanvasDoc, id: string) => { const { left, top } = doc.nodes[id]!.styles; return [left, top]; };

describe("computeSnapGuides", () => {
  it("snaps to the nearest edge or center within the threshold and draws the lines", () => {
    const result = computeSnapGuides(rect(103, 200, 50, 40), [rect(100, 20, 80, 60)], FRAME, 5);
    expect([result.x, result.y]).toEqual([100, 200]);
    expect(result.guides).toEqual([{ orientation: "vertical", kind: "edge", position: 100, start: 20, end: 240 }]);
    const centered = computeSnapGuides(rect(373, 278, 50, 40), [], FRAME, 5);
    expect([centered.x, centered.y]).toEqual([375, 280]);
    expect(centered.guides).toEqual([
      { orientation: "vertical", kind: "center", position: 400, start: 0, end: 600 }, { orientation: "horizontal", kind: "center", position: 300, start: 0, end: 800 },
    ]);
    expect(computeSnapGuides(rect(106, 200, 50, 40), [rect(100, 20, 80, 60)], FRAME, 5)).toMatchObject({ x: 106, guides: [] });
    expect(computeSnapGuides(rect(105, 200, 50, 40), [rect(100, 20, 80, 60)], null, 5).x).toBe(100);
  });

  it("prefers the closest target and joins the lines of all layers that line up", () => {
    const { x, guides } = computeSnapGuides(rect(203, 300, 60, 40), [rect(200, 0, 60, 40), rect(200, 100, 90, 40), rect(207, 200, 10, 10)], null, 6);
    expect(x).toBe(200);
    expect(guides).toEqual([
      { orientation: "vertical", kind: "edge", position: 200, start: 0, end: 340 }, { orientation: "vertical", kind: "center", position: 230, start: 0, end: 340 }, { orientation: "vertical", kind: "edge", position: 260, start: 0, end: 340 },
    ]);
  });

  it("measures the distance to the nearest neighbor on each side, or to the artboard", () => {
    const { spacing } = computeSnapGuides(rect(300, 200, 100, 100), [rect(10, 210, 50, 50), rect(200, 250, 60, 100), rect(450, 0, 50, 100), rect(320, 340, 50, 50)], FRAME, 0);
    expect(spacing.map(({ side, distance, to, index }) => [side, distance, to, index])).toEqual([["top", 200, "frame", null], ["right", 400, "frame", null], ["bottom", 40, "layer", 3], ["left", 40, "layer", 1]]);
    expect(spacing[3]!.line).toEqual({ x1: 260, y1: 275, x2: 300, y2: 275 });
    expect(spacing[2]!.line).toEqual({ x1: 345, y1: 300, x2: 345, y2: 340 });
  });

  it("does not lose a touching neighbor to rounding", () => {
    const { spacing } = computeSnapGuides(rect(0, 0, 33.337, 10), [rect(33.337, 0, 20, 10)], rect(0, 0, 100, 10), 0);
    expect(spacing.find(({ side }) => side === "right")).toMatchObject({ distance: 0, to: "layer", index: 0 });
  });

  it("ignores rectangles without numbers", () => {
    expect(computeSnapGuides(rect(10, 10, 5, 5), [rect(Number.NaN, 0, 1, 1)], null, 5)).toEqual({ x: 10, y: 10, guides: [], spacing: [] });
    expect(computeSnapGuides(rect(10, 10, 5, 5), [rect(11, 90, 5, 5)], null, Number.NaN).x).toBe(10);
  });
});

describe("alignLayerPatches", () => {
  const doc = board({ p: [10, 20, 100, 40], q: [200, 100, 50, 80], r: [400, 300, 30, 10] });
  const after = (mode: AlignMode, ids = ["p", "q", "r"]) => apply(doc, alignLayerPatches(doc, ids, mode));

  it("lines several layers up with their common bounds", () => {
    const lefts = (mode: AlignMode) => ["p", "q", "r"].map((id) => place(after(mode), id)[0]);
    const tops = (mode: AlignMode) => ["p", "q", "r"].map((id) => place(after(mode), id)[1]);
    expect(lefts("left")).toEqual(["10px", "10px", "10px"]);
    expect(lefts("center-x")).toEqual(["170px", "195px", "205px"]);
    expect(lefts("right")).toEqual(["330px", "380px", "400px"]);
    expect(tops("top")).toEqual(["20px", "20px", "20px"]);
    expect(tops("center-y")).toEqual(["145px", "125px", "160px"]);
    expect(tops("bottom")).toEqual(["270px", "230px", "300px"]);
    expect(alignLayerPatches(doc, ["p", "q", "r"], "left").map((op) => "nodeId" in op && op.nodeId)).toEqual(["q", "r"]);
  });

  it("lines one layer up with its artboard, and artboards with each other", () => {
    expect(place(after("center-x", ["p"]), "p")).toEqual(["350px", "20px"]);
    expect(place(after("bottom", ["p"]), "p")).toEqual(["10px", "560px"]);
    const frames = apply(doc, alignLayerPatches(doc, ["hero", "board"], "top"));
    expect([frames.frames.hero!.y, frames.frames.board!.y]).toEqual([0, 0]);
    expect(alignLayerPatches(doc, ["board"], "left")).toEqual([]);
  });

  it("makes equal gaps between three or more layers and keeps the outer two", () => {
    expect(["p", "q", "r"].map((id) => place(after("distribute-h", ["r", "p", "q"]), id)[0])).toEqual(["10px", "230px", "400px"]);
    expect(["p", "q", "r"].map((id) => place(after("distribute-v"), id)[1])).toEqual(["20px", "140px", "300px"]);
    expect(alignLayerPatches(doc, ["p", "q"], "distribute-h")).toEqual([]);
  });

  it("tells the place a browser would give, or that it does not know", () => {
    const at = (styles: StyleInput) => layerRect(board({ p: [10, 20, 50, 40, styles] }), "p");
    expect(at({})).toEqual(rect(110, 70, 50, 40));
    expect(at({ "margin-left": 30, "margin-top": "-5px" })).toEqual(rect(140, 65, 50, 40));
    expect(at({ "max-width": 20, "min-height": 60 })).toEqual(rect(110, 70, 20, 60));
    const unknown: StyleInput[] = [{ translate: "-50% 0" }, { transform: "rotate(3deg)" }, { "box-sizing": "content-box" }, { "margin-left": "auto" }, { "max-width": "50%" }, { left: "50%" }, { width: null }];
    for (const styles of unknown) expect(at(styles), JSON.stringify(styles)).toBeNull();
    const nested = (styles: StyleInput) => layerRect(apply(board({ box: [100, 100, 200, 200, styles] }), [{ op: "insert", parentId: "box", node: { id: "inner", tag: "div", styles: { position: "absolute", left: 5, top: 5, width: 20, height: 20 } } }]), "inner");
    expect(nested({ "border-width": "thick", "border-style": "solid" })).toEqual(rect(210, 160, 20, 20));
    expect(nested({ "border-width": "8px", "border-style": "none" })).toEqual(rect(205, 155, 20, 20));
    expect(nested({ scale: "2" })).toBeNull();
  });

  it("moves measured layers by the distance they are off, in the unit they use", () => {
    const styles = (more: StyleInput, measured: Rect, mode: AlignMode = "left") => {
      const start = board({ p: [40, 0, 10, 10], q: [0, 50, 100, 40, more] });
      return apply(start, alignLayerPatches(start, ["p", "q"], mode, { measured: { q: measured } })).nodes.q!.styles;
    };
    expect(styles({ left: "50%", translate: "-50% 0" }, rect(450, 100, 100, 40))).toMatchObject({ left: "calc(50% - 310px)", translate: "-50% 0" });
    expect(styles({ left: "calc(50% - 310px)" }, rect(150, 100, 100, 40))).toMatchObject({ left: "calc(50% - 320px)" });
    expect(styles({ left: "5%", right: "5%", width: null }, rect(145, 100, 720, 40))).toMatchObject({ left: "calc(5% - 5px)", right: "calc(5% + 5px)" });
    expect(styles({ left: 0, right: 0, "margin-left": "auto", "margin-right": "auto" }, rect(450, 100, 100, 40))).toMatchObject({ left: "-310px", right: "310px" });
    const scaled = apply(board({ box: [0, 0, 400, 400, { scale: "2" }] }), ["m", "n"].map((id, i) => ({ op: "insert", parentId: "box", node: { id, tag: "div", styles: { position: "absolute", left: i * 50, top: 0, width: 10, height: 10 } } }) as const));
    expect(alignLayerPatches(scaled, ["m", "n"], "left", { measured: { m: rect(0, 0, 20, 20), n: rect(100, 0, 20, 20) } })).toEqual([]);
    expect(styles({ left: null, "margin-left": 7 }, rect(157, 100, 100, 40))).toMatchObject({ left: "33px", "margin-left": "7px" });
    expect(styles({ left: null, translate: "3px" }, rect(160, 100, 100, 40)).left).toBeUndefined();
  });

  it("respects layers held from the right, borders, locks and the flow", () => {
    const mixed = board({ p: [10, 0, 100, 40], q: [200, 0, 50, 40, { left: null, right: 100 }], locked: [500, 0, 20, 20], box: [300, 200, 200, 200, { border: "10px solid #000000" }] });
    const locked = apply(mixed, [{ op: "toggle", nodeId: "locked", locked: true }, { op: "insert", parentId: "box", node: { id: "inner", tag: "div", styles: { position: "absolute", left: 5, top: 5, width: 20, height: 20 } } }]);
    const measured = { q: rect(100 + 650, 50, 50, 40) };
    expect(alignLayerPatches(locked, ["p", "q"], "left", { measured })).toEqual([{ op: "update_style", nodeId: "q", styles: { right: "740px" } }]);
    expect(alignLayerPatches(locked, ["p", "locked"], "left")).toEqual([]);
    expect(apply(locked, alignLayerPatches(locked, ["p", "locked"], "right")).nodes.p!.styles.left).toBe("420px");
    expect(layerRect(locked, "inner")).toEqual(rect(415, 265, 20, 20));
    expect(alignLayerPatches(locked, ["a", "b", "constructor", "missing"], "left")).toEqual([]);
    expect(alignLayerPatches(locked, ["a", "b"], "left", { measured: { a: rect(0, 0, 10, 10), b: rect(50, 0, 10, 10) } })).toEqual([]);
  });
});

describe("wrapInAutoLayoutPatches", () => {
  const options = { newId: () => "wrap" };

  it("wraps absolute layers in the order they stand, with their gap and place", () => {
    const doc = board({ q: [130, 100, 50, 80], p: [20, 100, 100, 40], r: [190, 100, 30, 10] });
    const ops = wrapInAutoLayoutPatches(doc, ["q", "p", "r"], "row", options);
    const { doc: next, dropped } = applyLayerPatches(doc, ops);
    expect(dropped).toEqual([]);
    expect(treeProblems(next)).toEqual([]);
    expect(next.nodes.board!.children).toEqual(["wrap"]);
    expect(next.nodes.wrap).toMatchObject({ name: "Row", children: ["p", "q", "r"], styles: { position: "absolute", left: "20px", top: "100px", display: "flex", "flex-direction": "row", gap: "10px", "align-items": "flex-start", "padding-top": "0px" } });
    expect(next.nodes.p!.styles).toEqual({ width: "100px", height: "40px", "flex-shrink": "0" });
  });

  it("finds a centered column and rounds an uneven gap to the middle one", () => {
    const doc = board({ p: [100, 0, 100, 40], q: [125, 52, 50, 40], r: [140, 116, 20, 20] });
    const next = apply(doc, wrapInAutoLayoutPatches(doc, ["p", "q", "r"], "column", options));
    expect(next.nodes.wrap!.styles).toMatchObject({ "flex-direction": "column", gap: "18px", "align-items": "center" });
  });

  it("turns an empty box behind the others into the flex box, with the space around them as padding", () => {
    const doc = board({ back: [100, 100, 300, 100, { border: "2px solid #000000" }], p: [120, 130, 50, 40], q: [186, 130, 50, 40] });
    const next = apply(doc, wrapInAutoLayoutPatches(doc, ["q", "back", "p"], "row", options));
    expect(next.nodes.wrap).toBeUndefined();
    expect(next.nodes.back).toMatchObject({ children: ["p", "q"], styles: { left: "100px", width: "300px", display: "flex", gap: "16px", "padding-top": "28px", "padding-right": "162px", "padding-bottom": "28px", "padding-left": "18px" } });
  });

  it("keeps the measured size and place of layers that took them from the box around them", () => {
    const doc = board({ p: [0, 0, 1, 40, { left: 20, right: 20, width: null }], q: [20, 60, 1, 1, { width: "50%", height: "25%", "margin-left": 20, translate: "-50% 0" }], r: [500, 300, 1, 20, { width: null }] });
    const measured = { p: rect(120, 50, 760, 40), q: rect(120, 110, 400, 150), r: rect(600, 350, 300, 20) };
    const next = apply(doc, wrapInAutoLayoutPatches(doc, ["p", "q", "r"], "column", { ...options, measured }));
    expect(next.nodes.p!.styles).toEqual({ width: "760px", height: "40px", "flex-shrink": "0" });
    expect(next.nodes.q!.styles).toEqual({ width: "400px", height: "150px", "flex-shrink": "0" });
    expect(next.nodes.r!.styles.width).toBe("300px");
    const turned = apply(doc, [{ op: "update_style", nodeId: "q", styles: { rotate: "4deg" } }]);
    expect(wrapInAutoLayoutPatches(turned, ["p", "q"], "column", { ...options, measured })).toEqual([]);
  });

  it("keeps the width of text that breaks because its room ends, wherever it is anchored", () => {
    const text = (more: StyleInput, width: number) => {
      const doc = board({ p: [0, 0, 1, 1, { left: null, width: null, height: null, ...more }], q: [0, 100, 10, 10] });
      const measured = { p: rect(200, 50, width, 48) };
      return apply(doc, wrapInAutoLayoutPatches(doc, ["p", "q"], "column", { ...options, measured })).nodes.p!.styles.width;
    };
    expect(text({ left: "50%", translate: "-50% 0" }, 400)).toBe("400px");
    expect(text({ left: "50%", translate: "-50% 0" }, 200)).toBeUndefined();
    expect(text({ right: 20 }, 780)).toBe("780px");
    expect(text({ left: 20 }, 300)).toBeUndefined();
  });

  it("gives layers that share a flex box or a grid the same room in the new box", () => {
    const cards = (display: StyleInput, card: StyleInput) => apply(sampleDoc(), [{ op: "insert", parentId: "page-1", node: { id: "board", tag: "div", styles: { left: 0, top: 0, width: 800, height: 600, ...display }, children: ["p", "q", "r"].map((id) => ({ id, tag: "div", styles: card })) } }]);
    const measured = { p: rect(0, 0, 256, 40), q: rect(272, 0, 256, 40) };
    const wrap = (doc: CanvasDoc, direction: "row" | "column", known = true) => apply(doc, wrapInAutoLayoutPatches(doc, ["p", "q"], direction, { ...options, ...(known ? { measured } : {}) })).nodes;
    const flex = cards({ display: "flex", gap: 16 }, { flex: "1" });
    expect(wrap(flex, "row").wrap!.styles).toMatchObject({ width: "528px", "flex-shrink": "0", gap: "16px", "align-items": "stretch" });
    expect(wrap(flex, "row").p!.styles).toEqual({ flex: "1" });
    expect(wrap(flex, "row", false).wrap!.styles).toMatchObject({ flex: "2", gap: "16px" });
    expect(wrap(flex, "column").p!.styles).toEqual({ width: "256px" });
    const grid = wrap(cards({ display: "grid", "grid-template-columns": "repeat(3, minmax(0, 1fr))", gap: 16 }, {}), "row");
    expect(grid.wrap!.styles).toMatchObject({ "grid-column": "span 2 / span 2", gap: "16px" });
    expect(grid.p!.styles).toEqual({ width: "256px", "flex-shrink": "0" });
    const basis = wrap(cards({ display: "flex", gap: 16 }, { "flex-basis": "25%" }), "row");
    expect([basis.wrap!.styles.width, basis.p!.styles["flex-basis"]]).toEqual(["528px", "256px"]);
    const placed = (p: StyleInput, q: StyleInput, direction: "row" | "column", known: Record<string, Rect>) => {
      const doc = apply(cards({ display: "grid", gap: 16 }, {}), [{ op: "update_style", nodeId: "p", styles: p }, { op: "update_style", nodeId: "q", styles: q }]);
      const { nodes } = apply(doc, wrapInAutoLayoutPatches(doc, ["p", "q"], direction, { ...options, measured: known }));
      return [nodes.wrap!.styles["grid-column"], nodes.wrap!.styles["grid-row"], nodes.p!.styles["grid-column"], nodes.p!.styles.width];
    };
    const below = { p: rect(0, 0, 800, 40), q: rect(0, 56, 800, 40) };
    expect(placed({ "grid-column": "1 / -1" }, { "grid-column": "1 / -1" }, "column", below)).toEqual(["1 / -1", "span 2 / span 2", undefined, undefined]);
    expect(placed({ "grid-column-start": "1", "grid-column-end": "3" }, {}, "row", { p: rect(0, 0, 528, 40), q: rect(544, 0, 256, 40) })).toEqual(["1 / span 3", undefined, undefined, "528px"]);
    expect(placed({ "grid-column-start": "2" }, { "grid-column-start": "3" }, "row", { p: rect(272, 0, 256, 40), q: rect(544, 0, 256, 40) })).toEqual(["2 / span 2", undefined, undefined, "256px"]);
    expect(placed({}, { "grid-column": "span 2 / span 2" }, "column", { p: rect(0, 0, 256, 40), q: rect(0, 56, 528, 40) })).toEqual(["span 2 / span 2", "span 2 / span 2", undefined, "256px"]);
    const narrow = apply(sampleDoc(), wrapInAutoLayoutPatches(sampleDoc(), ["title", "row"], "column", { ...options, measured: { title: rect(0, 0, 800, 40), row: rect(0, 40, 300, 40) } }));
    expect(narrow.nodes.wrap!.styles["align-items"]).toBe("stretch");
    const full = cards({}, { width: "100%" });
    expect(apply(full, wrapInAutoLayoutPatches(full, ["p", "q"], "column", { ...options, measured: { p: rect(0, 0, 800, 40), q: rect(0, 40, 800, 40) } })).nodes.p!.styles).toEqual({ width: "100%" });
  });

  it("keeps a layer positioned while others count from it", () => {
    const doc = apply(board({ p: [0, 0, 100, 40], q: [0, 50, 100, 40] }), [{ op: "insert", parentId: "p", node: { tag: "div", styles: { position: "absolute", left: 1, top: 1 } } }]);
    const next = apply(doc, wrapInAutoLayoutPatches(doc, ["p", "q"], "column", options));
    expect([next.nodes.p!.styles.position, next.nodes.q!.styles.position]).toEqual(["relative", undefined]);
  });

  it("wraps layers of a flow in place, and refuses what it cannot keep right", () => {
    const doc = sampleDoc();
    const next = apply(doc, wrapInAutoLayoutPatches(doc, ["b", "a"], "row", options));
    expect(next.nodes.row!.children).toEqual(["wrap"]);
    expect(next.nodes.wrap).toMatchObject({ children: ["a", "b"], styles: { gap: "8px" } });
    expect(next.nodes.wrap!.styles.position).toBeUndefined();
    const tall = { title: rect(0, 0, 800, 60), row: rect(0, 84, 800, 40) };
    const stacked = apply(apply(doc, [{ op: "update_style", nodeId: "row", styles: { "margin-top": 24 } }]), wrapInAutoLayoutPatches(apply(doc, [{ op: "update_style", nodeId: "row", styles: { "margin-top": 24 } }]), ["title", "row"], "column", { ...options, measured: tall }));
    expect(stacked.nodes.wrap!.styles).toMatchObject({ gap: "24px", "align-items": "stretch" });
    expect(stacked.nodes.row!.styles["margin-top"]).toBeUndefined();
    for (const ids of [[], ["hero"], ["a", "title"], ["missing", "constructor"]]) expect(wrapInAutoLayoutPatches(doc, ids, "row", options)).toEqual([]);
    const unsized = board({ p: [0, 0, 10, 10, { width: null }], q: [20, 0, 10, 10] });
    expect(wrapInAutoLayoutPatches(unsized, ["p", "q"], "row", options)).toEqual([]);
  });
});
