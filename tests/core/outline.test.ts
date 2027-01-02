import { describe, expect, it } from "vitest";
import { exportBriefHtml, exportInlineHtml } from "../../src/core/codegen.ts";
import { parseDeclarations, sanitizeStyles, shortStyles } from "../../src/core/css.ts";
import { outline, weigh } from "../../src/core/outline.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { cropOf, pictureKeys, planPicture } from "../../src/core/picture.ts";
import { createDemoDoc } from "../../src/core/seed.ts";
import { sampleDoc } from "../helpers.ts";

const ids = (text: string) => text.split("\n").filter((line) => !line.startsWith(".")).map((line) => line.trim().split(" ")[0]!);

describe("outline", () => {
  it("says one line for each layer, with its ID, place, text and state", () => {
    const { doc } = applyLayerPatches(sampleDoc(), [
      { op: "create_component", nodeId: "row" }, { op: "toggle", nodeId: "b", hidden: true }, { op: "update_text", nodeId: "title", text: `One\n"two" ${"x".repeat(100)}` },
      { op: "insert", parentId: "side", node: { html: '<svg data-name="Mark" viewBox="0 0 8 8"><path d="M0 0h8"/><path d="M0 4h8"/></svg>' } },
    ]);
    const { text, shown, total } = outline(doc, ["hero", "side"], { maxChars: 4000 });
    const mark = doc.nodes.side!.children[0]!;
    expect(text.split("\n")).toEqual([
      "hero section 800x600@0,0 rev 2 Hero", ` title h1 Title 'One\\n"two" ${"x".repeat(70)}…+30'`, " row div!component Row", "  a button A 'First'", "  b button!hidden B 'Second'",
      "side div 300x400@880,0 rev 2 Side", ` ${mark} svg Mark`,
    ]);
    expect([shown, total]).toEqual([7, 7]);
    expect(outline(doc, ["side"], { maxChars: 4000, drawings: true }).shown).toBe(4);
  });

  it("writes styles that repeat only once", () => {
    const styles = { color: "#ff0000", "font-weight": "700" };
    const { doc } = applyLayerPatches(sampleDoc(), ["a", "b"].map((nodeId) => ({ op: "update_style" as const, nodeId, styles })));
    const { text } = outline(doc, ["row"], { maxChars: 4000, styles: true });
    expect(text.split("\n").slice(0, 2)).toEqual([".s1 {color:#ff0000;font-weight:700}", "row div {display:flex;gap:8px;padding:8px 16px}"]);
    expect(text.match(/font-weight/g)).toHaveLength(1);
    expect(text).toContain(" a button.s1 A 'First'");
  });

  it("folds deep levels instead of cutting the end off, and stays below its limit in every script", () => {
    const filled = (word: string) => applyLayerPatches(sampleDoc(), [{
      op: "insert", parentId: "side", node: { id: "list", tag: "div", children: Array.from({ length: 12 }, (_, i) => ({ id: `part${i}`, tag: "div", name: `Part ${i}`, children: Array.from({ length: 12 }, (__, j) => ({ tag: "p", text: `${word} ${i}.${j}` })) })) },
    }]).doc;
    for (const word of ["Something to read", "읽을거리가 여기에 있습니다"]) for (const maxChars of [600, 1500, 4000]) {
      const { text, shown, total } = outline(filled(word), ["side"], { maxChars });
      expect(weigh(JSON.stringify(text))).toBeLessThanOrEqual(maxChars);
      expect(total).toBe(158);
      // Every part is named, and the layers that are not shown are counted where they are.
      for (let i = 0; i < 12; i += 1) expect(text).toContain(`part${i} div`);
      // With more room the closed layers say what is in them.
      if (maxChars === 1500) expect(text).toMatch(/ part3 div\+12 Part 3 ~'.+ 3\.0/);
      const folded = [...text.matchAll(/ div\+(\d+)/g)].reduce((sum, [, count]) => sum + Number(count), 0);
      expect(shown + folded).toBe(total);
    }
  });

  it("goes on with a cursor until every layer was shown once", () => {
    const doc = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "side", node: { tag: "div", children: Array.from({ length: 200 }, (_, i) => ({ tag: "p", text: `Line ${i}` })) } }]).doc;
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = outline(doc, ["side"], { maxChars: 1000, depth: 9, ...(cursor ? { cursor } : {}) });
      expect(weigh(JSON.stringify(page.text))).toBeLessThanOrEqual(1000);
      seen.push(...ids(page.text));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(202);
    expect(new Set(seen).size).toBe(202);
    for (const cursor of ["9:gone", "side", "", "x:side"]) expect(outline(doc, ["side"], { maxChars: 1000, cursor }).shown).toBe(0);
  });
});

describe("layers without names", () => {
  it("marks each drawing, so that the same one is known in any size and color", () => {
    const draw = (d: string, more: string) => `<svg viewBox="0 0 8 8" ${more}><path d="${d}"/></svg>`;
    const { doc } = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: `<div>${draw("M0 0h8", 'width="8" stroke="#ff0000"')}${draw("M0 4h8", 'width="8"')}${draw("M0 0h8", 'width="20"')}</div>` } }]);
    const marks = [...outline(doc, ["side"], { maxChars: 4000 }).text.matchAll(/ svg@(\w{4})$/gm)].map(([, mark]) => mark);
    expect(marks).toHaveLength(3);
    expect(marks[0]).toBe(marks[2]);
    expect(marks[0]).not.toBe(marks[1]);
  });
});

describe("short styles", () => {
  it("are written as a person would, and lead back to the same styles", () => {
    const short = (css: string) => Object.entries(shortStyles(sanitizeStyles(parseDeclarations(css), [], "") as Record<string, string>)).map(([name, value]) => `${name}:${value}`).join(";");
    for (const css of ["padding:8px", "padding:8px 16px", "margin:1px 2px 3px", "margin:1px 2px 3px 4px", "border:1px solid #e2e4e8", "border:2px dashed $color-line", "color:red;padding:4px;gap:2px", "padding-top:3px", "border-width:1px 2px;border-style:solid;border-color:red", "border-width:$w;border-style:solid;border-color:red", "padding:calc(1px + 2px)"]) {
      const styles = sanitizeStyles(parseDeclarations(css), [], "");
      expect(sanitizeStyles(shortStyles(styles as Record<string, string>), [], "")).toEqual(styles);
      if (!/calc|-(top|width)/.test(css)) expect(short(css).length).toBeLessThanOrEqual(css.length);
    }
  });
});

describe("brief HTML", () => {
  it("gives the same layers when it is sent back, without the drawings in it", () => {
    for (const id of ["demo-hero", "demo-pricing", "demo-mobile"]) {
      const doc = createDemoDoc();
      for (const part of doc.nodes[id]!.children) {
        const html = exportBriefHtml(doc, part);
        expect(html).not.toMatch(/<svg|<path|box-sizing/);
        const before = exportInlineHtml(doc, part);
        const result = applyLayerPatches(doc, [{ op: "replace", nodeId: part, node: { html } }], { references: true });
        expect(result.dropped).toEqual([]);
        expect(exportInlineHtml(result.doc, part)).toBe(before);
        // Nothing has changed, so every layer keeps its ID and name.
        expect(result.doc.nodes).toEqual(doc.nodes);
        const copy = applyLayerPatches(doc, [{ op: "insert", parentId: id, node: { html } }], { references: true });
        expect(exportInlineHtml(copy.doc, copy.created[0]!)).toBe(before);
      }
    }
  });
});

describe("pictures", () => {
  it("cuts a region or the surroundings of a layer out of its artboard", () => {
    const board = { width: 800, height: 600 };
    const layer = { x: 700, y: 20, width: 90, height: 40 };
    expect(cropOf(board, layer, {})).toEqual(layer);
    expect(cropOf(board, layer, { pad: 40 })).toEqual({ x: 660, y: 0, width: 140, height: 100 });
    expect(cropOf(board, layer, { region: { x: 10, y: 10, width: 500, height: 10 } })).toEqual({ x: 710, y: 30, width: 80, height: 10 });
    expect(cropOf(board, layer, { region: { x: 200, y: 0, width: 5, height: 5 } })).toBeNull();
    expect(cropOf(board, { ...layer, x: 760 }, {})).toMatchObject({ x: 760, width: 90 });
  });

  it("makes pictures smaller but never larger than asked, and keeps them below the longest side", () => {
    const screen = { x: 0, y: 0, width: 1440, height: 900 };
    expect(planPicture([screen], { scale: 1, maxWidth: 720 })).toMatchObject({ width: 720, height: 450, scale: 0.5 });
    expect(planPicture([screen], { scale: 0.25, maxWidth: 720 })).toMatchObject({ width: 360, height: 225 });
    expect(planPicture([{ ...screen, width: 4500, height: 4500 }], { scale: 2 })).toMatchObject({ width: 2000, height: 2000 });
  });

  it("lays artboards out on a sheet without one covering another", () => {
    for (const count of [2, 3, 6, 7, 32]) {
      const boxes = Array.from({ length: count }, (_, i) => ({ x: 0, y: 0, width: i % 3 === 0 ? 390 : 1440, height: i % 3 === 0 ? 844 : 900 }));
      const { width, height, tiles, scale } = planPicture(boxes, { scale: 1 });
      expect(width).toBeLessThanOrEqual(1440);
      expect(height).toBeLessThanOrEqual(2000);
      expect(width * height).toBeLessThanOrEqual(1_300_000);
      expect(planPicture(boxes, { scale: 1, maxWidth: 1900 }).scale).toBeGreaterThanOrEqual(scale);
      tiles.forEach((tile, i) => {
        expect(tile.x + tile.width).toBeLessThanOrEqual(width);
        expect(tile.y + tile.height).toBeLessThanOrEqual(height);
        expect(tile.width / boxes[i]!.width).toBeCloseTo(scale, 1);
        for (const other of tiles.slice(i + 1)) expect(tile.x + tile.width <= other.x || other.x + other.width <= tile.x || tile.y + tile.height <= other.y - 20 || other.y + other.height <= tile.y - 20).toBe(true);
      });
    }
  });

  it("changes the key with what is seen, and only then", () => {
    const doc = createDemoDoc();
    const key = (at = doc, more = {}) => pictureKeys(at, { ids: ["demo-hero"], scale: 1, ...more }).join();
    const after = (...ops: Parameters<typeof applyLayerPatches>[1]) => key(applyLayerPatches(doc, ops).doc);
    const [layer] = doc.nodes["demo-hero"]!.children as [string];
    expect(key(createDemoDoc())).toBe(key());
    expect(after({ op: "rename", nodeId: layer, name: "Other" })).toBe(key());
    expect(after({ op: "update_style", nodeId: "demo-hero", styles: { left: 9000 } })).toBe(key());
    expect(after({ op: "update_style", nodeId: "demo-mobile", styles: { color: "#ff0000" } })).toBe(key());
    const others = [after({ op: "update_style", nodeId: layer, styles: { color: "#ff0000" } }), after({ op: "toggle", nodeId: layer, hidden: true }), after({ op: "update_style", nodeId: "demo-hero", styles: { width: 1281 } }), key(doc, { scale: 2 }), key(doc, { pad: 4 })];
    expect(new Set([key(), ...others]).size).toBe(6);
    const withToken = (value: string): typeof doc => ({ ...applyLayerPatches(doc, [{ op: "update_style", nodeId: layer, styles: { color: "$color-ink" } }]).doc, tokens: { "color-ink": value } });
    expect(key(withToken("#111111"))).not.toBe(key(withToken("#222222")));
  });
});
