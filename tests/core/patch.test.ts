import { describe, expect, it } from "vitest";
import { applyLayerPatches, PatchError } from "../../src/core/patch.ts";
import { resolveComment } from "../../src/core/comments.ts";
import { parseFrame, serializeFrame } from "../../src/core/records.ts";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

describe("applyLayerPatches", () => {
  it("applies all nine ops in one batch and raises the artboard rev once", () => {
    const doc = sampleDoc();
    const { doc: next, created } = applyLayerPatches(doc, [
      { op: "insert", parentId: "row", index: 1, node: { id: "c", tag: "span", text: "New" } },
      { op: "update_style", nodeId: "title", styles: { color: "#ff0000", "font-size": null } },
      { op: "update_text", nodeId: "title", text: "Changed" },
      { op: "update_attrs", nodeId: "a", attrs: { "aria-label": "First button" } },
      { op: "rename", nodeId: "row", name: "Actions" },
      { op: "toggle", nodeId: "b", hidden: true, locked: true },
      { op: "move", nodeId: "a", parentId: "row", index: 2 },
      { op: "duplicate", nodeId: "b" },
      { op: "delete", nodeId: "c" },
    ]);
    expect(next.nodes.title).toMatchObject({ text: "Changed", styles: { color: "#ff0000" } });
    expect(next.nodes.title!.styles["font-size"]).toBeUndefined();
    expect(next.nodes.a!.attrs["aria-label"]).toBe("First button");
    expect(next.nodes.row!.name).toBe("Actions");
    expect(next.nodes.b).toMatchObject({ hidden: true, locked: true });
    expect(next.nodes.c).toBeUndefined();
    expect(next.nodes.row!.children).toEqual(["b", created[0], "a"]);
    expect(next.frames.hero!.rev).toBe(doc.frames.hero!.rev + 1);
    expect(next.frames.side).toBe(doc.frames.side);
    expect(treeProblems(next)).toEqual([]);
  });

  it("changes nothing when one op of the batch is invalid", () => {
    const doc = sampleDoc();
    const copy = structuredClone(doc);
    const bad: [LayerPatchOp, string][] = [
      [{ op: "delete", nodeId: "missing" }, "not_found"],
      [{ op: "move", nodeId: "row", parentId: "a" }, "invalid_target"],
      [{ op: "move", nodeId: "row", parentId: "row" }, "invalid_target"],
      [{ op: "move", nodeId: "a", parentId: "page-1" }, "invalid_target"],
      [{ op: "move", nodeId: "hero", parentId: "side" }, "invalid_target"],
      [{ op: "insert", parentId: "row", node: { id: "title", tag: "p", text: "x" } }, "id_in_use"],
      [{ op: "update_text", nodeId: "row", text: "x" }, "invalid_target"],
      [{ op: "insert", parentId: "row", node: { tag: "script", text: "x" } }, "invalid_op"],
      [{ op: "explode" } as unknown as LayerPatchOp, "invalid_op"],
    ];
    for (const [op, code] of bad) {
      let caught: unknown;
      try {
        applyLayerPatches(doc, [{ op: "rename", nodeId: "a", name: "Renamed" }, op]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PatchError);
      expect(caught).toMatchObject({ code, index: 1 });
    }
    expect(doc).toEqual(copy);
  });

  it("keeps objects of untouched layers and returns the same document for a batch without effect", () => {
    const doc = sampleDoc();
    const next = apply(doc, [{ op: "update_text", nodeId: "title", text: "Other" }]);
    expect(next.nodes.a).toBe(doc.nodes.a);
    expect(next.nodes.row).toBe(doc.nodes.row);
    expect(apply(doc, [{ op: "rename", nodeId: "a", name: "A" }])).toBe(doc);
  });

  it("treats an artboard as a layer whose place and size are styles", () => {
    const doc = sampleDoc();
    const { doc: moved, dropped } = applyLayerPatches(doc, [
      { op: "update_style", nodeId: "side", styles: { left: 40, top: "-20px", width: "500px", height: "auto", position: "absolute", color: "#111111" } },
    ]);
    expect(moved.frames.side).toMatchObject({ x: 40, y: -20, width: 500, height: 400 });
    expect(moved.nodes.side!.styles).toEqual({ color: "#111111" });
    expect(dropped).toHaveLength(2);
    const { doc: copied, created } = applyLayerPatches(doc, [{ op: "duplicate", nodeId: "hero" }]);
    expect(copied.pages[0]!.frameIds).toEqual(["hero", created[0], "side"]);
    expect(copied.frames[created[0]!]!.x).toBe(880);
    expect(treeProblems(copied)).toEqual([]);
    expect(treeProblems(apply(doc, [{ op: "delete", nodeId: "hero" }]))).toEqual([]);
  });

  it("inserts several layers from one HTML fragment in order", () => {
    const { doc, created } = applyLayerPatches(sampleDoc(), [
      { op: "insert", parentId: "row", index: 0, node: { html: '<p style="color:red">Hi <b>you</b> there</p>\n<img alt="x">' } },
    ]);
    expect(doc.nodes.row!.children.slice(0, 2)).toEqual(created);
    expect(doc.nodes[created[0]!]!.children.map((id) => doc.nodes[id]!.text)).toEqual(["Hi ", "you", " there"]);
  });

  it("treats names every object has as unknown IDs", () => {
    const doc = sampleDoc();
    for (const id of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(() => applyLayerPatches(doc, [{ op: "rename", nodeId: id, name: "x" }]), id).toThrow(PatchError);
      expect(() => resolveComment(doc, id, true), id).toThrow();
      const { created } = applyLayerPatches(doc, [{ op: "insert", parentId: "row", node: { id, tag: "div" } }]);
      expect(created[0]).not.toBe(id);
    }
  });

  it("stores only what it can read again", () => {
    const { doc, dropped } = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "row", node: { tag: "textarea", children: [{ tag: "span", text: "x" }] } }]);
    expect(dropped).toHaveLength(1);
    expect(parseFrame(serializeFrame(doc, "hero")!)!.nodes).toEqual(Object.fromEntries(Object.entries(doc.nodes).filter(([id]) => id !== "side")));
    const many = { op: "insert", parentId: "side", node: { tag: "div", children: Array.from({ length: 3000 }, () => ({ tag: "p" })) } } as const;
    expect(() => applyLayerPatches(doc, [many, many])).toThrow(/5000 layers/);
  });

  it("lets an artboard that is over the limit be edited and emptied, but not filled", () => {
    const doc = sampleDoc();
    const extra = Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`x${i}`, { id: `x${i}`, tag: "p", name: "X", parentId: "side", children: [], styles: {}, attrs: {} }]));
    const full = { ...doc, nodes: { ...doc.nodes, ...extra, side: { ...doc.nodes.side!, children: Object.keys(extra) } } };
    expect(apply(full, [{ op: "rename", nodeId: "side", name: "Full" }]).nodes.side!.name).toBe("Full");
    expect(apply(full, [{ op: "delete", nodeId: "x1" }]).nodes.x1).toBeUndefined();
    expect(apply(full, [{ op: "delete", nodeId: "x1" }, { op: "insert", parentId: "side", node: { tag: "p", text: "swap" } }]).nodes.x1).toBeUndefined();
    expect(() => apply(full, [{ op: "insert", parentId: "side", node: { tag: "p", text: "more" } }])).toThrow(/5000 layers/);
    expect(() => apply(full, [{ op: "move", nodeId: "a", parentId: "side" }])).toThrow(/5000 layers/);
  });
});
