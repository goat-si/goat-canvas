import { describe, expect, it } from "vitest";
import { alignShifts, spreadShifts } from "../../src/panels/arrange.ts";
import { dropOps, placeAt } from "../../src/panels/layerDrop.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

const item = (id: string, x: number, width: number) => ({ id, rect: { x, y: x * 2, width, height: width / 2 } });
const by = (shifts: { id: string; by: number }[]) => Object.fromEntries(shifts.map((shift) => [shift.id, shift.by]));

describe("align and distribute", () => {
  const items = [item("a", 10, 20), item("b", 100, 60), item("c", 50, 40)];
  const within = { x: 10, y: 20, width: 150, height: 210 };
  it("moves every item to one edge or the middle", () => {
    expect(by(alignShifts(items, "left", within))).toEqual({ a: 0, b: -90, c: -40 });
    expect(by(alignShifts(items, "center", within))).toEqual({ a: 65, b: -45, c: 15 });
    expect(by(alignShifts(items, "right", within))).toEqual({ a: 130, b: 0, c: 70 });
    expect(by(alignShifts(items, "bottom", within))).toEqual({ a: 200, b: 0, c: 110 });
  });
  it("makes the gaps equal and keeps the outer two", () => {
    expect(by(spreadShifts(items, "x"))).toEqual({ a: 0, c: -5, b: 0 });
    expect(by(spreadShifts(items.slice(0, 2), "x"))).toEqual({ a: 0, b: 0 });
  });
});

describe("drops in the layer list", () => {
  const doc = apply(sampleDoc(), [
    { op: "insert", parentId: "row", node: { id: "c", tag: "button", name: "C", text: "Third" } },
    { op: "insert", parentId: "page-1", node: { id: "last", tag: "div", name: "Last", styles: { width: 100, height: 100 } } },
  ]);
  const drop = (moving: string[], id: string, where: "before" | "after" | "inside", from = doc) => apply(from, dropOps(from, moving, { id, where }));

  it("moves several layers together and keeps their order", () => {
    expect(drop(["a", "b"], "c", "after").nodes.row!.children).toEqual(["c", "a", "b"]);
    expect(drop(["b", "c"], "a", "before").nodes.row!.children).toEqual(["b", "c", "a"]);
    const moved = drop(["a", "c"], "side", "inside");
    expect(moved.nodes.side!.children).toEqual(["a", "c"]);
    expect(moved.nodes.row!.children).toEqual(["b"]);
    expect(treeProblems(moved)).toEqual([]);
  });
  it("reorders artboards, also several at once", () => {
    expect(drop(["hero", "side"], "last", "after").pages[0]!.frameIds).toEqual(["last", "hero", "side"]);
    expect(drop(["last"], "hero", "before").pages[0]!.frameIds).toEqual(["last", "hero", "side"]);
  });
  it("reads the place from the height in the row", () => {
    expect([0.1, 0.5, 0.9].map((at) => placeAt(doc, ["a"], "side", at)?.where)).toEqual([undefined, "inside", undefined]);
    expect([0.1, 0.4, 0.9].map((at) => placeAt(doc, ["last"], "side", at)?.where)).toEqual(["before", "before", undefined]);
    expect(placeAt(doc, [], "side", 0.5)).toBeNull();
    expect(placeAt(doc, ["title"], "row", 0.9)).toEqual({ id: "row", where: "after" });
    expect(placeAt(doc, ["title"], "row", 0.9, true)).toEqual({ id: "a", where: "before" });
  });
  it("refuses a drop into itself, a mix of artboards and layers, and anything locked", () => {
    expect(dropOps(doc, ["row"], { id: "a", where: "before" })).toEqual([]);
    expect(dropOps(doc, ["hero", "a"], { id: "side", where: "after" })).toEqual([]);
    expect(dropOps(doc, ["a"], { id: "title", where: "inside" })).toEqual([]);
    expect(dropOps(doc, ["a"], { id: "a", where: "after" })).toEqual([]);
    const locked = apply(doc, [{ op: "toggle", nodeId: "side", locked: true }]);
    expect(dropOps(locked, ["a"], { id: "side", where: "inside" })).toEqual([]);
    expect(dropOps(locked, ["side"], { id: "hero", where: "before" })).toEqual([]);
  });
});
