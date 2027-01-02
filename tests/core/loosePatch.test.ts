import { describe, expect, it } from "vitest";
import { exportInlineHtml } from "../../src/core/codegen.ts";
import { applyLayerPatches, framesTouchedBy, PatchError } from "../../src/core/patch.ts";
import { parseFrame, serializeFrame } from "../../src/core/records.ts";
import type { CanvasDoc, LoosePatchOp } from "../../src/core/types.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

const apply = (doc: CanvasDoc, ops: LoosePatchOp[]) => {
  const result = applyLayerPatches(doc, ops);
  expect(treeProblems(result.doc)).toEqual([]);
  return result;
};
function refusal(doc: CanvasDoc, ops: LoosePatchOp[]): PatchError {
  try {
    applyLayerPatches(doc, ops);
  } catch (error) {
    if (error instanceof PatchError) return error;
    throw error;
  }
  throw new Error("The batch was applied");
}
const html = (doc: CanvasDoc, id: string) => exportInlineHtml(doc, id);
const ICON = '<span data-name="Bell" style="display:flex;color:#333333"><svg viewBox="0 0 8 8" width="8" height="8"><path d="M1 1h6"/><path d="M1 4h6"/></svg></span>';

describe("layers named by what they show", () => {
  it("edits the one layer that fits and says which one it was", () => {
    const { doc, found } = apply(sampleDoc(), [
      { op: "update_text", find: "Hello", text: "Hi" }, { op: "update_style", find: { name: "Row", in: "Hero" }, styles: { gap: 12 } }, { op: "update", find: { tag: "button", nth: -1 }, name: "Last", text: "Third", styles: { color: "#ff0000" } },
    ]);
    expect(doc.nodes.title!.text).toBe("Hi");
    expect(doc.nodes.row!.styles.gap).toBe("12px");
    expect(doc.nodes.b).toMatchObject({ name: "Last", text: "Third", styles: { color: "#ff0000" } });
    expect(found).toEqual([{ op: 0, ids: ["title"] }, { op: 1, ids: ["row"] }, { op: 2, ids: ["b"] }]);
  });

  it("refuses several matches, names them, and applies nothing of the batch", () => {
    const doc = sampleDoc();
    const error = refusal(doc, [{ op: "update_text", nodeId: "title", text: "Hi" }, { op: "update_style", find: { tag: "button" }, styles: { color: "#ff0000" } }]);
    expect(error).toMatchObject({ code: "ambiguous", index: 1, details: { total: 2, matches: [{ id: "a", path: "Hero / Row / A", text: "First" }, { id: "b" }] } });
    expect(doc).toEqual(sampleDoc());
    expect(refusal(doc, [{ op: "delete", find: "nowhere" }]).code).toBe("not_found");
    expect(refusal(doc, [{ op: "delete", find: { in: "hero" } }]).code).toBe("invalid_op");
    expect(refusal(doc, [{ op: "delete", find: { tag: "button", nth: 3 } }]).message).toContain("only 2 matches");
    expect(refusal(doc, [{ op: "delete", nodeId: "a", find: "First" }]).code).toBe("invalid_op");
    for (const word of ["constructor", "__proto__", "toString"]) expect(refusal(doc, [{ op: "delete", find: { name: "A", in: word } }]).code).toBe("not_found");
  });

  it("takes whole words before parts of them, and a part only if it is the only one", () => {
    const { doc } = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "long", tag: "p", text: "Hello there" } }, { op: "update_style", find: "Hello", styles: { color: "#ff0000" } }]);
    expect(doc.nodes.title!.styles.color).toBe("#ff0000");
    expect(doc.nodes.long!.styles.color).toBeUndefined();
    expect(apply(doc, [{ op: "update_text", find: "hello th", text: "Bye" }]).doc.nodes.long!.text).toBe("Bye");
    // What moves or removes a layer needs more than a part of its name.
    for (const op of ["delete", "move", "replace"] as const) {
      expect(refusal(doc, [{ op, find: "hello th", parentId: "hero", node: { html: "<p>New</p>" } }])).toMatchObject({ code: "not_found", details: { total: 1, matches: [{ id: "long" }] } });
    }
    expect(apply(doc, [{ op: "delete", find: "hello there" }]).doc.nodes.long).toBeUndefined();
  });

  it("exchanges one part of a text, which has to be there once", () => {
    const doc = apply(sampleDoc(), [{ op: "update_text", nodeId: "title", text: "Pay within 14 days, or 14% more" }]).doc;
    expect(apply(doc, [{ op: "update", nodeId: "title", old: "14 days", text: "30 days" }]).doc.nodes.title!.text).toBe("Pay within 30 days, or 14% more");
    for (const old of ["14", "never"]) expect(refusal(doc, [{ op: "update_text", nodeId: "title", old, text: "x" }]).code).toBe("invalid_op");
  });

  it("makes the same change on a list of layers, and leaves out what went with another one", () => {
    const { doc, changed } = apply(sampleDoc(), [{ op: "update_style", nodeIds: ["a", "b", "a"], styles: { color: "#ff0000" } }]);
    expect(changed.toSorted()).toEqual(["a", "b"]);
    expect(Object.keys(apply(doc, [{ op: "delete", nodeIds: ["row", "a", "b"] }]).doc.nodes)).toEqual(["hero", "title", "side"]);
    expect(framesTouchedBy(doc, [{ op: "toggle", nodeIds: ["a", "side"], hidden: true }]).toSorted()).toEqual(["hero", "side"]);
    expect(refusal(doc, [{ op: "toggle", nodeIds: ["a", "gone"], hidden: true }]).code).toBe("not_found");
    expect(refusal(doc, [{ op: "toggle", nodeIds: ["a"], find: "B", hidden: true }]).code).toBe("invalid_op");
  });

  it("puts artboards into rows", () => {
    const page = apply(sampleDoc(), [{ op: "duplicate", nodeId: "side", as: "c" }, { op: "rename", nodeId: "@c", name: "Third" }]);
    const places = (ops: LoosePatchOp[]) => Object.values(apply(page.doc, ops).doc.frames).map(({ x, y }) => [x, y]);
    expect(places([{ op: "arrange", parentId: "page-1", columns: 2, gap: 20 }])).toEqual([[0, 0], [820, 0], [0, 620]]);
    expect(places([{ op: "arrange", nodeIds: ["side", "hero"], styles: { left: 100, top: 50 } }])).toEqual([[980, 50], [100, 50], [1260, 0]]);
    expect(framesTouchedBy(page.doc, [{ op: "arrange", parentId: "page-1" }])).toHaveLength(3);
    expect(refusal(page.doc, [{ op: "arrange", nodeIds: ["a", "b"] }]).code).toBe("invalid_target");
  });

  it("changes every match with all, and looks at the artboards it will change", () => {
    const ops: LoosePatchOp[] = [{ op: "update_style", find: { tag: "button" }, all: true, styles: { color: "#ff0000" } }];
    const { doc, changed } = apply(sampleDoc(), ops);
    expect(changed.toSorted()).toEqual(["a", "b"]);
    expect(doc.frames.hero!.rev).toBe(2);
    expect(framesTouchedBy(sampleDoc(), ops)).toEqual(["hero"]);
    expect(framesTouchedBy(sampleDoc(), [{ op: "duplicate", find: "Row", parentId: "side" }])).toEqual(["side"]);
  });
});

describe("edits that reach other pages", () => {
  it("changes matches on several pages only if the page is named", () => {
    const two = { ...sampleDoc(), pages: [...sampleDoc().pages, { id: "page-2", name: "Flows", frameIds: [] }] };
    const doc = apply(two, [{ op: "duplicate", nodeId: "hero", parentId: "page-2" }]).doc;
    const ops = (where?: string): LoosePatchOp[] => [{ op: "update_style", find: { name: "A", ...(where ? { in: where } : {}) }, all: true, styles: { color: "#ff0000" } }];
    expect(refusal(doc, ops())).toMatchObject({ code: "ambiguous", details: { total: 2, pages: [{ id: "page-1", matches: 1 }, { id: "page-2", name: "Flows", matches: 1 }] } });
    expect(apply(doc, ops("page-1")).changed).toEqual(["a"]);
    expect(apply(doc, ops("Flows")).changed).not.toContain("a");
    expect(refusal(doc, [{ op: "insert", parentId: "row", find: "A", node: { tag: "p" } }]).code).toBe("invalid_op");
  });
});

describe("one batch that copies and edits", () => {
  it("names a copy, edits layers inside it, and leaves the source alone", () => {
    const before = sampleDoc();
    const { doc, created, copies } = apply(before, [
      { op: "duplicate", nodeId: "hero", as: "copy", name: "Second", styles: { left: 0, top: 700 } },
      { op: "update_text", find: { name: "Title", in: "@copy" }, text: "Bye" },
      { op: "delete", find: { name: "B", in: "@copy" } },
      { op: "insert", parentId: "@copy", node: { tag: "p", text: "New" } },
    ]);
    const [copy] = created as [string];
    expect(doc.frames[copy]).toMatchObject({ x: 0, y: 700, width: 800, rev: 1 });
    expect(doc.nodes[copy]!.name).toBe("Second");
    expect(copies![0]!.ids.get("title")).toBe(doc.nodes[copy]!.children[0]);
    expect(doc.nodes[copies![0]!.ids.get("title")!]!.text).toBe("Bye");
    expect(html(doc, "hero")).toBe(html(before, "hero"));
    expect(refusal(before, [{ op: "update_text", nodeId: "@copy", text: "x" }]).message).toContain("no earlier op");
  });

  it("keeps a link that an edit set on a copy", () => {
    const linked = apply(sampleDoc(), [{ op: "set_link", nodeId: "a", linkToArtboardId: "hero" }]).doc;
    const { doc, copies } = apply(linked, [{ op: "duplicate", nodeId: "hero", as: "copy" }, { op: "set_link", find: { name: "B", in: "@copy" }, linkToArtboardId: "hero" }]);
    const ids = copies![0]!.ids;
    expect(doc.nodes[ids.get("a")!]!.linkToArtboardId).toBe(ids.get("hero"));
    expect(doc.nodes[ids.get("b")!]!.linkToArtboardId).toBe("hero");
  });

  it("records changes inside an instance as overrides, so that they outlive an edit of the component", () => {
    const made = apply(sampleDoc(), [
      { op: "create_component", nodeId: "row" }, { op: "instantiate_component", find: "Row", parentId: "side", as: "copy", styles: { gap: 20 } },
      { op: "update_text", find: { name: "A", in: "@copy" }, text: "Mine" },
    ]);
    const [root] = made.created as [string];
    const { doc } = apply(made.doc, [{ op: "update_text", nodeId: "a", text: "Theirs" }, { op: "update_text", nodeId: "b", text: "Both" }, { op: "update_style", nodeId: "row", styles: { gap: 2 } }]);
    expect(doc.nodes[root]!.children.map((id) => doc.nodes[id]!.text)).toEqual(["Mine", "Both"]);
    expect(doc.nodes[root]!.styles.gap).toBe("20px");
    // Copies follow their master. With all, only the master is edited, and nothing is cut off from it.
    const all = apply(doc, [{ op: "update_style", find: { name: "B" }, all: true, styles: { color: "#ff0000" } }]);
    expect(all.found![0]!.ids).toEqual(["b"]);
    expect(all.doc.nodes[all.doc.nodes[root]!.children[1]!]).toMatchObject({ styles: { color: "#ff0000" } });
    expect(all.doc.nodes[all.doc.nodes[root]!.children[1]!]!.overrides).toBeUndefined();
  });
});

describe("replace", () => {
  const drawn = () => apply(sampleDoc(), [{ op: "insert", parentId: "row", index: 1, node: { html: ICON } }, { op: "insert", parentId: "side", node: { html: ICON } }]).doc;
  const NEW = '<span data-name="Bell" style="display:flex;color:#ff0000"><svg viewBox="0 0 9 9" width="9" height="9"><path d="M2 2h6"/></svg></span>';

  it("puts one drawing everywhere, in the same place, and keeps the IDs", () => {
    const before = drawn();
    const old = before.nodes.row!.children[1]!;
    const { doc, found, dropped } = apply(before, [{ op: "replace", find: { name: "Bell" }, all: true, node: { html: NEW } }]);
    expect(dropped).toEqual([]);
    expect(found![0]!.ids).toHaveLength(2);
    expect(doc.nodes.row!.children).toEqual(["a", old, "b"]);
    const pasted = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: NEW } }]);
    for (const id of found![0]!.ids) expect(html(doc, id)).toBe(html(pasted.doc, pasted.created[0]!));
  });

  it("gives a layer of another kind a new ID and the old name", () => {
    const { doc, created } = apply(drawn(), [{ op: "replace", nodeId: "a", node: { html: "<a style=\"color:#00ff00\">Link</a>" } }]);
    expect(doc.nodes.a).toBeUndefined();
    expect(doc.nodes.row!.children[0]).toBe(created[0]);
    expect(doc.nodes[created[0]!]).toMatchObject({ tag: "a", name: "A", text: "Link" });
  });

  it("changes a component in all instances and keeps what each of them has changed", () => {
    const base = drawn();
    const icon = base.nodes.row!.children[1]!;
    const made = apply(base, [{ op: "create_component", nodeId: icon }, { op: "instantiate_component", nodeId: icon, parentId: "side", styles: { color: "#0000ff" } }]);
    const { doc } = apply(made.doc, [{ op: "replace", nodeId: icon, node: { html: NEW } }]);
    const copy = doc.nodes[made.created[0]!]!;
    expect(copy).toMatchObject({ instanceOf: icon, overrides: ["styles.color"], styles: { color: "#0000ff" } });
    expect(doc.nodes[copy.children[0]!]!.attrs.viewBox).toBe("0 0 9 9");
    expect(doc.nodes[copy.children[0]!]!.children).toHaveLength(1);
    expect(refusal(doc, [{ op: "replace", nodeId: copy.children[0]!, node: { html: NEW } }]).code).toBe("invalid_target");
    expect(refusal(doc, [{ op: "replace", nodeId: icon, node: { html: "<div></div>" } }]).code).toBe("invalid_target");
    expect(refusal(doc, [{ op: "replace", nodeId: "hero", node: { html: "<div></div>" } }]).code).toBe("invalid_target");
    expect(refusal(doc, [{ op: "replace", nodeId: "a", node: { html: "<i>1</i><i>2</i>" } }]).code).toBe("invalid_op");
  });
});

describe("layers used again inside new HTML", () => {
  it("copies a layer with changes, between the elements around it", () => {
    const { doc, created, dropped } = apply(sampleDoc(), [{
      op: "insert", parentId: "side", node: { html: '<div><p>Before</p><use-layer name="Row" in="Hero" rename="Copied row" style="gap:3px"><set name="A" style="color:#ff0000">One</set><set text="Second" hidden/></use-layer><use-layer id="title"/><p>After</p></div>' },
    }]);
    expect(dropped).toEqual([]);
    const [, row, title, after] = doc.nodes[created[0]!]!.children.map((id) => doc.nodes[id]!);
    expect(row).toMatchObject({ name: "Copied row", tag: "div", styles: { gap: "3px", display: "flex" } });
    expect(row!.children.map((id) => doc.nodes[id])).toMatchObject([{ text: "One", styles: { color: "#ff0000" } }, { text: "Second", hidden: true }]);
    expect(title).toMatchObject({ tag: "h1", text: "Hello" });
    expect(after!.text).toBe("After");
    expect(doc.nodes.a!.text).toBe("First");
  });

  it("makes an instance of a component, with the changes as overrides, and stores only what older versions know", () => {
    const made = apply(sampleDoc(), [
      { op: "create_component", nodeId: "row" }, { op: "insert", parentId: "side", node: { html: '<section><use-layer name="Row"><set name="A">One</set></use-layer></section>' } },
    ]);
    const root = made.doc.nodes[made.doc.nodes[made.created[0]!]!.children[0]!]!;
    expect(root.instanceOf).toBe("row");
    expect(made.doc.nodes[root.children[0]!]).toMatchObject({ text: "One", sourceId: "a", overrides: ["text"] });
    const stored = serializeFrame(made.doc, "side")!;
    expect(stored).not.toMatch(/use-layer|"use"|"named"/);
    expect(Object.keys(parseFrame(stored)!.nodes)).toHaveLength(5);
  });

  it("refuses what it cannot place and applies nothing", () => {
    const doc = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }]).doc;
    const use = (code: string, parentId = "side") => refusal(doc, [{ op: "insert", parentId, node: { html: code } }]);
    expect(use('<div><use-layer name="Nothing"/></div>').code).toBe("not_found");
    expect(use('<div><use-layer tag="button"/></div>').code).toBe("ambiguous");
    expect(use('<div><use-layer id="hero"/></div>').message).toContain("artboard");
    expect(use('<use-layer name="Row"/>', "page-1").code).toBe("invalid_target");
    expect(use('<div><use-layer name="Row"/></div>', "row").message).toContain("inside itself");
    expect(use('<div><use-layer name="Title"><p>Forgot to close</p></use-layer></div>').message).toContain("holds only <set");
  });

  it("stops before a short text becomes millions of layers", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "big", tag: "div", name: "Big", children: Array.from({ length: 2000 }, () => ({ tag: "i" })) } }]).doc;
    const error = refusal(doc, [{ op: "insert", parentId: "hero", node: { html: `<div>${'<use-layer name="Big"/>'.repeat(3000)}</div>` } }]);
    expect(error.message).toContain("at most 20000 layers");
  });

  it("stays an unknown element where nobody can look a layer up", async () => {
    const { sanitizeInput } = await import("../../src/core/sanitizer.ts");
    const dropped: string[] = [];
    const [box] = sanitizeInput({ html: '<div><use-layer name="Row"/><p>Text</p></div>' }, dropped);
    expect(box!.children.map((node) => node.tag)).toEqual(["div", "p"]);
    expect(dropped.join()).toContain("turned into a box");
  });
});

/** Whatever earlier operations of a batch did to a component, a name means the same as if they had been sent one by one. */
it.each(Array.from({ length: 150 }, (_, seed) => seed))("a batch gives the same design as its operations one by one (seed %i)", (seed) => {
  let state = seed * 7919 + 1;
  const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
  const doc = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side", name: "Copy" }]).doc;
  const names = ["A", "B", "Title", "Row", "Copy", "A", "B"];
  const ops = Array.from({ length: 6 + random(10) }, (_, i): LoosePatchOp => {
    const where = ["Hero", "Side"][random(2)]!;
    const find = { name: names[random(names.length)]!, in: where };
    const styles = { color: `#0000${10 + random(80)}` };
    return [
      (): LoosePatchOp => ({ op: "update_text", find, text: `Text ${i}` }), (): LoosePatchOp => ({ op: "update", find, styles, hidden: random(2) === 0 }),
      (): LoosePatchOp => ({ op: "insert", parentId: "row", node: { html: `<p data-name="New ${i}">New ${i}</p>` } }), (): LoosePatchOp => ({ op: "delete", find }),
      (): LoosePatchOp => ({ op: "insert", parentId: "side", node: { html: `<div><use-layer name="Row" in="Hero" rename="Used ${i}"><set name="A" style="color:#00ff00">Used ${i}</set></use-layer></div>` } }),
      (): LoosePatchOp => ({ op: "update_style", find: { tag: "button" }, all: true, styles }), (): LoosePatchOp => ({ op: "replace", find, node: { html: `<button data-name="A" style="color:#123456">Again ${i}</button>` } }),
    ][random(7)]!();
  });
  const look = (at: CanvasDoc) => ["hero", "side"].map((id) => html(at, id));
  let single: CanvasDoc = doc;
  const fitting: LoosePatchOp[] = [];
  for (const op of ops) {
    try {
      single = applyLayerPatches(single, [op]).doc;
      fitting.push(op);
    } catch (error) {
      expect(error).toBeInstanceOf(PatchError);
      // What is refused alone is refused in a batch too, and takes the whole batch with it.
      expect(() => applyLayerPatches(doc, [...fitting, op])).toThrow(PatchError);
    }
  }
  expect(look(apply(doc, fitting).doc)).toEqual(look(single));
});
