import { describe, expect, it } from "vitest";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { addPage } from "../../src/core/pages.ts";
import { Tangled, writeOrder } from "../../src/storage/order.ts";
import { parseFrame, serializeFrame } from "../../src/core/records.ts";
import type { Slot } from "../../src/storage/syncRecords.ts";
import { apply, sampleDoc } from "../helpers.ts";

const box = (id: string, parentId: string, children: readonly string[] = []) => ({ op: "insert", parentId, node: { id, tag: "div", children: children.map((child) => ({ id: child, tag: "div" })) } }) as LayerPatchOp;
const link = (nodeId: string, linkToArtboardId: string): LayerPatchOp => ({ op: "set_link", nodeId, linkToArtboardId });
const move = (nodeId: string, parentId: string, index?: number) => ({ op: "move", nodeId, parentId, ...(index === undefined ? {} : { index }) }) as LayerPatchOp;
const del = (nodeId: string): LayerPatchOp => ({ op: "delete", nodeId });
const make = (nodeId: string): LayerPatchOp => ({ op: "create_component", nodeId });
const use = (nodeId: string, parentId: string): LayerPatchOp => ({ op: "instantiate_component", nodeId, parentId });

const slotsOf = (doc: CanvasDoc) => new Map<string, Slot>(Object.keys(doc.frames).map((id) => {
  const value = serializeFrame(doc, id)!;
  return [`canvas/frame/${id}`, { rev: 1, value, ref: doc.frames[id], record: parseFrame(value)! }];
}));
const orderOf = (before: CanvasDoc, ops: LayerPatchOp[]) => writeOrder(before, apply(before, ops), slotsOf(before)).map((key) => key.replace("canvas/frame/", "").replace("canvas/", ""));
const adviceFor = (before: CanvasDoc, ops: LayerPatchOp[]): [readonly string[], string] => {
  try {
    return [[], orderOf(before, ops).join()];
  } catch (error) {
    if (!(error instanceof Tangled)) throw error;
    return [[...error.frames].sort(), error.advice];
  }
};
/** Two artboards, and a component `row` in the first one. */
const withMaster = (...more: LayerPatchOp[]) => apply(sampleDoc(), [make("row"), ...more]);

describe("the order in which the artboards of one change are stored", () => {
  it.each<[string, CanvasDoc, LayerPatchOp[], string[]]>([
    ["nothing", sampleDoc(), [], []],
    ["several new artboards that do not need each other", sampleDoc(), [box("three", "page-1"), box("one", "page-1"), box("two", "page-1")], ["one", "three", "two", "index"]],
    ["changes in one artboard, also in the order of its layers", sampleDoc(), [box("x", "hero"), move("b", "row", 0), del("title")], ["hero"]],
    ["changes in several artboards", sampleDoc(), [box("x", "side"), box("y", "hero")], ["hero", "side"]],
    ["the target of a link before the link", sampleDoc(), [box("z", "page-1"), link("title", "z")], ["z", "hero", "index"]],
    ["a chain of links from the end", sampleDoc(), [box("one", "page-1", ["one-in"]), box("two", "page-1", ["two-in"]), box("three", "page-1"), link("one-in", "two"), link("two-in", "three")], ["three", "two", "one", "index"]],
    ["a layer in its new artboard before it leaves the old one", sampleDoc(), [move("row", "side")], ["side", "hero"]],
    ["a layer that moves to where another one is inserted", sampleDoc(), [box("x", "side"), move("title", "side")], ["side", "hero"]],
    ["several layers on the same way", sampleDoc(), [move("row", "side"), move("title", "side")], ["side", "hero"]],
    ["a layer that moves out of an artboard that is deleted", sampleDoc(), [move("row", "side"), del("hero")], ["side", "hero", "index"]],
    ["a component before its instances", sampleDoc(), [make("row"), use("row", "side")], ["hero", "side"]],
    ["instances let go before their component is deleted", withMaster(use("row", "side")), [del("row")], ["side", "hero"]],
    ["links let go before their target is deleted", apply(sampleDoc(), [link("title", "side")]), [del("side")], ["hero", "side", "index"]],
    ["a new layer in a component before the instances get it", withMaster(use("row", "side")), [box("new", "row")], ["hero", "side"]],
    ["a layer leaves the instances before the component", withMaster(use("row", "side")), [del("a")], ["side", "hero"]],
    ["a new look of a component", withMaster(use("row", "side")), [{ op: "update_style", nodeId: "a", styles: { color: "red" } }], ["hero", "side"]],
    ["a new look of a component whose artboard comes later in the alphabet", apply(sampleDoc(), [box("card", "side"), make("card"), use("card", "hero")]), [{ op: "update_style", nodeId: "card", styles: { color: "red" } }], ["side", "hero"]],
    ["instances of components that exist, each in the other's artboard", withMaster(box("card", "side"), make("card")), [use("row", "side"), use("card", "hero")], ["hero", "side"]],
    ["an instance of a component that exists, where a layer of its artboard moves to", withMaster(), [move("title", "side"), use("row", "side")], ["side", "hero"]],
    ["a component that loses a layer, with its first instance", withMaster(), [del("a"), use("row", "side")], ["hero", "side"]],
    ["a layer that leaves the artboard of a component for one with an instance of it", apply(sampleDoc(), [box("card", "side"), make("card"), use("card", "hero"), box("x", "side")]), [move("x", "hero")], ["hero", "side"]],
    ["a layer that goes the other way", withMaster(use("row", "side")), [move("title", "side")], ["side", "hero"]],
    ["an artboard that changes its place in the page", sampleDoc(), [move("side", "page-1", 0)], ["index"]],
  ])("%s", (_name, before, ops, expected) => {
    expect(orderOf(before, ops)).toEqual(expected);
  });

  it("moves an artboard to another page with its own record first", () => {
    const { doc, pageId } = addPage(sampleDoc());
    expect(orderOf(doc, [move("side", pageId)])).toEqual(["side", "index"]);
  });

  it.each<[string, CanvasDoc, LayerPatchOp[], RegExp]>([
    ["layers that change places between two artboards", apply(sampleDoc(), [box("other", "side")]), [move("title", "side"), move("other", "hero")], /one direction first/],
    ["new artboards that link to each other", sampleDoc(), [box("hero2", "page-1", ["h"]), box("side2", "page-1", ["s"]), link("h", "side2"), link("s", "hero2")], /Insert the artboards first/],
    ["artboards that are deleted and link to each other", apply(sampleDoc(), [link("title", "side"), box("s", "side"), link("s", "hero")]), [del("hero"), del("side")], /one artboard with each call/],
    ["new components that are used in each other's artboard", apply(sampleDoc(), [box("card", "side")]), [make("row"), make("card"), use("row", "side"), use("card", "hero")], /Create or change the components first/],
    ["a component that gets and loses layers", withMaster(use("row", "side")), [box("new", "row"), del("a")], /Add layers to the component first/],
  ])("has none for %s, and says how to split them", (_name, before, ops, advice) => {
    const [frames, text] = adviceFor(before, ops);
    expect(frames).toHaveLength(2);
    expect(text).toMatch(advice);
  });

  it("names only the artboards that need each other", () => {
    const before = apply(sampleDoc(), [box("other", "side"), box("third", "page-1")]);
    expect(adviceFor(before, [move("title", "side"), move("other", "hero"), move("b", "third")])[0]).toEqual(["hero", "side"]);
  });
});
