import { describe, expect, it } from "vitest";
import { exportBriefHtml, exportInlineHtml } from "../../src/core/codegen.ts";
import { addComment } from "../../src/core/comments.ts";
import { applyLayerPatches, framesTouchedBy, PatchError } from "../../src/core/patch.ts";
import { parseFrame, serializeFrame } from "../../src/core/records.ts";
import { insideMaster, instanceRoot } from "../../src/core/components.ts";
import { subtreeIds } from "../../src/core/tree.ts";
import type { CanvasDoc, LayerTreeInput, LoosePatchOp } from "../../src/core/types.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

const apply = (doc: CanvasDoc, ops: LoosePatchOp[]) => {
  const result = applyLayerPatches(doc, ops, { references: true });
  expect(treeProblems(result.doc)).toEqual([]);
  return result;
};
function refusal(doc: CanvasDoc, ops: LoosePatchOp[]): PatchError {
  try {
    applyLayerPatches(doc, ops, { references: true });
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
      { op: "update_text", find: "Hello", text: "Hi" }, { op: "update_style", find: { name: "Row", in: "Hero" }, styles: { gap: 12 } }, { op: "update", find: { tag: "button", in: "Hero", nth: -1 }, name: "Last", text: "Third", styles: { color: "#ff0000" } },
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
    expect(refusal(doc, [{ op: "delete", find: { tag: "button", in: "hero", nth: 3 } }]).message).toContain("only 2 matches");
    for (const where of [undefined, "page-1"]) expect(refusal(doc, [{ op: "delete", find: { tag: "button", nth: 1, ...(where ? { in: where } : {}) } }]).message).toContain("inside one artboard");
    expect(refusal(doc, [{ op: "delete", nodeId: "a", find: "First" }]).code).toBe("invalid_op");
    for (const word of ["constructor", "__proto__", "toString"]) expect(refusal(doc, [{ op: "delete", find: { name: "A", in: word } }]).code).toBe("not_found");
  });

  it("takes whole names and texts, and a part of one only to exchange that part", () => {
    const { doc } = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "long", tag: "p", text: "Hello there" } }, { op: "update_style", find: "Hello", styles: { color: "#ff0000" } }]);
    expect(doc.nodes.title!.styles.color).toBe("#ff0000");
    expect(doc.nodes.long!.styles.color).toBeUndefined();
    for (const op of ["update_text", "delete", "move", "replace", "toggle"] as const) {
      expect(refusal(doc, [{ op, find: "hello th", text: "x", hidden: true, parentId: "hero", node: { html: "<p>New</p>" } }])).toMatchObject({ code: "not_found", details: { total: 1, matches: [{ id: "long" }] } });
    }
    expect(apply(doc, [{ op: "update", find: "hello th", old: "there", text: "you" }]).doc.nodes.long!.text).toBe("Hello you");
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
    for (const op of ["toggle", "replace"] as const) for (const nodeIds of [["a", "gone"], ["gone"]]) expect(refusal(doc, [{ op, nodeIds, hidden: true, node: { tag: "p" } }]).code).toBe("not_found");
    expect(refusal(doc, [{ op: "replace", nodeId: "gone", node: { tag: "p" } }]).code).toBe("not_found");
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

describe("names in a batch", () => {
  it("mean the layers as they were before it, whatever it has done to them", () => {
    const list = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: [1, 2, 3, 4, 5].map((i) => `<li data-name="Row">Row text ${i}</li>`).join("") } }]).doc;
    const texts = (doc: CanvasDoc) => doc.nodes.side!.children.map((id) => doc.nodes[id]!.text);
    expect(texts(apply(list, [2, 3].map((nth) => ({ op: "delete", find: { name: "Row", in: "Side", nth } }))).doc)).toEqual(["Row text 1", "Row text 4", "Row text 5"]);
    const { doc } = apply(sampleDoc(), [{ op: "update_text", find: "Hello", text: "Bye" }, { op: "update_style", find: "Hello", styles: { color: "#ff0000" } }, { op: "rename", find: "Title", name: "Other" }]);
    expect(doc.nodes.title).toMatchObject({ name: "Other", text: "Bye", styles: { color: "#ff0000" } });
    expect(apply(sampleDoc(), [{ op: "rename", nodeId: "title", name: "Other" }, { op: "delete", find: "Other" }]).doc.nodes.title).toBeUndefined();
    expect(refusal(sampleDoc(), [{ op: "delete", find: "A" }, { op: "update_text", find: "A", text: "x" }]).message).toContain("removed by an earlier op");
    // A layer that the batch has made under the same name is not passed over in silence, nor taken for one that is gone.
    expect(refusal(sampleDoc(), [{ op: "duplicate", nodeId: "a" }, { op: "delete", nodeId: "a" }, { op: "update_text", find: "A", text: "x" }]).code).toBe("ambiguous");
    expect(refusal(sampleDoc(), [{ op: "duplicate", nodeId: "a" }, { op: "update_text", find: "A", text: "x" }]).code).toBe("ambiguous");
  });

  it("reach copies through the IDs of their originals", () => {
    const made = apply(sampleDoc(), [
      { op: "duplicate", nodeId: "hero", as: "b" }, { op: "update_text", nodeId: "@b/title", text: "Copy" }, { op: "delete", nodeIds: ["@b/a"] },
      { op: "insert", find: { name: "Row", in: "Hero" }, node: { tag: "i", text: "Found parent" } }, { op: "insert", parentId: "@b/row", node: { html: '<div><use-layer id="title"><set id="title" style="color:#ff0000">Third</set></use-layer></div>' } },
    ]);
    const { doc, copies } = made;
    const copy = (id: string) => doc.nodes[copies![0]!.ids.get(id)!];
    expect([copy("title")!.text, copy("a"), doc.nodes.title!.text]).toEqual(["Copy", undefined, "Hello"]);
    expect(doc.nodes.row!.children).toHaveLength(3);
    const box = doc.nodes[copy("row")!.children[1]!]!;
    expect(doc.nodes[box.children[0]!]).toMatchObject({ text: "Third", styles: { color: "#ff0000", "font-size": "40px" } });
    const linked = apply(apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }]).doc, [{ op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", nodeId: "@i/b", text: "Mine" }]);
    expect(linked.doc.nodes[linked.doc.nodes[linked.created[0]!]!.children[1]!]).toMatchObject({ text: "Mine", sourceId: "b", overrides: ["text"] });
    expect(refusal(sampleDoc(), [{ op: "duplicate", nodeId: "row", as: "b" }, { op: "delete", nodeId: "@b/title" }]).message).toContain("holds no copy");
  });
});

describe("what must not get lost or mixed up", () => {
  it("does not take one picture for another, or empty boxes for each other", () => {
    const image = (data: string) => `<img alt="x" src="data:image/png;base64,${data}">`;
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: `${image("AAAA")}${image("BBBB")}${image("AAAA").replace("<img", '<img width="9"')}<div></div><hr>` } }]).doc;
    const [logo, photo, again, empty] = doc.nodes.side!.children as [string, string, string, string];
    const { found } = apply(doc, [{ op: "replace", find: { like: logo }, all: true, node: { html: image("CCCC") } }]);
    expect(found![0]!.ids).toEqual([logo, again]);
    expect(found![0]!.ids).not.toContain(photo);
    expect(refusal(doc, [{ op: "delete", find: { like: empty }, all: true }]).code).toBe("invalid_target");
  });

  it("keeps a component that the new content refers to, and refuses to remove one by the way", () => {
    const base = apply(sampleDoc(), [{ op: "insert", parentId: "row", node: { html: ICON } }]).doc;
    const icon = base.nodes.row!.children[2]!;
    const doc = apply(base, [{ op: "create_component", nodeId: icon }, { op: "instantiate_component", nodeId: icon, parentId: "side" }]).doc;
    const brief = exportBriefHtml(doc, "row");
    expect(brief).toContain(`<use-layer id="${icon}"/>`);
    expect(apply(doc, [{ op: "replace", nodeId: "row", node: { html: brief } }]).doc.nodes).toEqual(doc.nodes);
    for (const tag of ["div", "section"]) expect(refusal(doc, [{ op: "replace", nodeId: "row", node: { html: `<${tag}><p>New</p></${tag}>` } }])).toMatchObject({ code: "invalid_target", details: { components: [icon] } });
  });

  it("does not hide or link new content because of what stood in its place", () => {
    const doc = apply(sampleDoc(), [{ op: "toggle", nodeId: "b", hidden: true }, { op: "set_link", nodeId: "b", linkToArtboardId: "side" }]).doc;
    const bar = (second: string) => `<div data-name="Row"><button data-name="A">First</button><button data-name="${second}">Help</button></div>`;
    const changed = apply(doc, [{ op: "replace", nodeId: "row", node: { html: bar("Help") } }]).doc;
    const [first, second] = changed.nodes.row!.children as [string, string];
    expect(first).toBe("a");
    expect(changed.nodes[second]!.hidden).toBeUndefined();
    expect(changed.nodes[second]!.linkToArtboardId).toBeUndefined();
    // Only the ID that brief writes, or the same content, leads to a layer with a state or a link.
    const guessed = apply(doc, [{ op: "replace", nodeId: "row", node: { html: bar("B") } }]);
    expect(guessed.doc.nodes.b).toBeUndefined();
    expect(guessed.notes).toEqual(['replace removed "B" (b) and with it that it was hidden, its link']);
    const brief = exportBriefHtml(doc, "row");
    expect(brief).toContain('<!--hidden, opens side--><button canvas-id="b"');
    expect(apply(doc, [{ op: "replace", nodeId: "row", node: { html: brief.replace("Second", "Help") } }]).doc.nodes.b).toMatchObject({ text: "Help", hidden: true, linkToArtboardId: "side" });
  });

  it("says which artboards lie on others after arranging some of them", () => {
    const three = apply(sampleDoc(), [{ op: "duplicate", nodeId: "side" }]).doc;
    const { notes } = apply(three, [{ op: "arrange", nodeIds: ["hero", three.pages[0]!.frameIds[2]!], gap: 80 }]);
    expect(notes).toEqual(['"Side copy" now lies on "Side" (side)']);
  });

  it("counts layers that only partly fit when all others are changed", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: "<p>Price</p><p>Price per month</p><p>Old price</p>" } }]).doc;
    expect(apply(doc, [{ op: "update_style", find: { text: "Price" }, all: true, styles: { color: "#ff0000" } }]).found).toEqual([{ op: 0, ids: [doc.nodes.side!.children[0]], similar: 2 }]);
  });

  it("does not let HTML from elsewhere copy layers out of the document", () => {
    const { doc, dropped, created } = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: '<div><use-layer text="Hello"></use-layer></div>' } }]);
    expect(dropped.join()).toContain("turned into a box");
    expect(JSON.stringify(created.map((id) => doc.nodes[doc.nodes[id]!.children[0]!]))).not.toContain("Hello");
  });
});

describe("what an independent review found", () => {
  it("compares deep layers without growing with every level", () => {
    const deep = `${"<div>".repeat(40)}<p>hi</p>${"</div>".repeat(40)}`;
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: `<div data-name="Tiny"><p>hi</p></div>${deep}` } }]).doc;
    const tiny = doc.nodes.side!.children[0]!;
    expect(apply(doc, [{ op: "update_style", find: { like: tiny }, all: true, styles: { color: "#ff0000" } }]).found![0]!.ids).toHaveLength(2);
  });

  it("goes on with the same layers when a row is taken out or the order changes", () => {
    const nav = apply(sampleDoc(), [
      { op: "insert", parentId: "side", node: { html: `<nav>${["Inbox", "Settings", "Debug", "Help"].map((name) => `<a>${name}</a>`).join("")}</nav>` }, as: "nav" },
      { op: "set_link", find: { text: "Settings", in: "@nav" }, linkToArtboardId: "hero" }, { op: "toggle", find: { text: "Debug", in: "@nav" }, hidden: true },
    ]);
    const [id] = nav.created as [string];
    const [inbox, settings, debug, help] = nav.doc.nodes[id]!.children as [string, string, string, string];
    const after = (...names: string[]) => apply(nav.doc, [{ op: "replace", nodeId: id, node: { html: `<nav>${names.map((name) => `<a>${name}</a>`).join("")}</nav>` } }]).doc.nodes[id]!.children;
    expect(after("Settings", "Debug", "Help")).toEqual([settings, debug, help]);
    expect(after("Help", "Inbox", "Settings")).toEqual([help, inbox, settings]);
    const [, added] = after("Inbox", "New", "Settings", "Debug", "Help");
    expect([inbox, settings, debug, help]).not.toContain(added);
  });

  it("does the same to every copy, and moves a list in its order", () => {
    const { doc, created } = apply(sampleDoc(), [{ op: "duplicate", nodeIds: ["a", "b"], name: "Copy", text: "New", styles: { opacity: 0.5 } }]);
    expect(created.map((id) => doc.nodes[id])).toMatchObject([{ name: "Copy", text: "New", styles: { opacity: "0.5" } }, { name: "Copy", text: "New", styles: { opacity: "0.5" } }]);
    const list = apply(doc, [{ op: "move", nodeIds: [...created, "title"], parentId: "row", index: 0 }]).doc;
    expect(list.nodes.row!.children.slice(0, 3)).toEqual([...created, "title"]);
  });

  it("can make all drawings like one of them, and move a reference while it replaces", () => {
    const icons = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: `<div data-name="One">${ICON}</div><div data-name="Two"><p>x</p></div>${ICON.replace("8px", "9px")}` } }]).doc;
    const [one, two, third] = icons.nodes.side!.children as [string, string, string];
    const source = icons.nodes[one]!.children[0]!;
    const all = apply(icons, [{ op: "replace", nodeIds: [source, third, "a"], node: { html: `<use-layer id="${source}"/>` } }]).doc;
    expect(all.nodes[one]!.children).toEqual([source]);
    expect(html(all, all.nodes.side!.children[2]!)).toBe(html(all, source));
    expect(html(all, all.nodes.row!.children[0]!)).toBe(html(all, source));
    const brief = exportBriefHtml(apply(icons, [{ op: "insert", parentId: "side", node: { id: "box", tag: "div" } }, { op: "move", nodeIds: [one, two], parentId: "box" }]).doc, "box");
    const boxed = apply(icons, [{ op: "insert", parentId: "side", node: { id: "box", tag: "div" } }, { op: "move", nodeIds: [one, two], parentId: "box" }]).doc;
    const drawing = `<use-layer id="${icons.nodes[source]!.children[0]!}"/>`;
    const other = brief.replace(drawing, "").replace("<p>x</p>", drawing);
    const swapped = apply(boxed, [{ op: "replace", nodeId: "box", node: { html: other } }]).doc;
    expect(swapped.nodes[source]!.children).toEqual([]);
    expect(swapped.nodes[two]!.children.map((id) => [swapped.nodes[id]!.tag, swapped.nodes[id]!.children.length])).toEqual([["svg", 2]]);
  });

  it("keeps line breaks, blanks and given names on the way out and back", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "box", tag: "div", children: [
      { tag: "p", name: "Address", text: "Street 1\nBerlin  \"Mitte\" <b>", styles: { "white-space": "pre-line" } }, { tag: "p", name: "Total", text: "Total: $40" }, { tag: "p", text: "Plain & simple" }, { tag: "span", text: " blank " },
    ] } }]).doc;
    expect(apply(doc, [{ op: "replace", nodeId: "box", node: { html: exportBriefHtml(doc, "box") } }]).doc.nodes).toEqual(doc.nodes);
  });

  it("leaves the state and the link with the place, also for another tag", () => {
    const doc = apply(sampleDoc(), [{ op: "toggle", nodeId: "a", hidden: true, locked: true }, { op: "set_link", nodeId: "a", linkToArtboardId: "side", transition: "fade" }]).doc;
    const { doc: next, created } = apply(doc, [{ op: "replace", nodeId: "a", node: { html: "<a>Go</a>" } }]);
    expect(next.nodes[created[0]!]).toMatchObject({ tag: "a", hidden: true, locked: true, linkToArtboardId: "side", transition: "fade" });
  });

  it("refuses an ID that is given twice, and a list that is replaced in itself", () => {
    expect(refusal(sampleDoc(), [{ op: "insert", parentId: "side", node: { tag: "div", children: [{ id: "dup", tag: "p" }, { id: "dup", tag: "p" }] } }]).code).toBe("id_in_use");
    const card = '<section data-name="Card"><p>Outer</p><section data-name="Card"><p>Inner</p></section></section>';
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: card } }]).doc;
    const { doc: next } = apply(doc, [{ op: "replace", find: { name: "Card" }, all: true, node: { html: "<section><h2>Head</h2></section>" } }]);
    expect(next.nodes.side!.children).toHaveLength(1);
    expect(next.nodes[next.nodes.side!.children[0]!]!.children.map((id) => next.nodes[id]!.tag)).toEqual(["h2"]);
  });

  it("limits the copies and changes of one batch", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "z", tag: "div", children: [{ tag: "p" }] } }]).doc;
    const double = Array.from({ length: 20 }, (): LoosePatchOp[] => [{ op: "duplicate", nodeId: "z", as: "b" }, { op: "move", nodeId: "@b", parentId: "z" }]).flat();
    expect(refusal(doc, double).message).toContain("at most 100000 layers");
    expect(refusal(doc, [{ op: "insert", parentId: "side", node: { html: `<div><use-layer id="row">${'<set name="A">x</set>'.repeat(1500)}</use-layer></div>` } }]).message).toContain("at most 1000 layers");
    for (const set of ["x", [1], [{}]]) expect(refusal(doc, [{ op: "insert", parentId: "side", node: { tag: "div", children: [{ use: "Row", set } as never] } }]).code).toBe("invalid_op");
  });
});

describe("what a second review found", () => {
  const tabs = (more: LoosePatchOp[] = []) => apply(sampleDoc(), [
    { op: "insert", parentId: "side", as: "nav", node: { html: `<nav>${[1, 2, 3].map((i) => `<a><svg viewBox="0 0 8 8"><path d="M0 ${i}h8"/></svg></a>`).join("")}</nav>` } }, ...more,
  ]);

  it("keeps links with their rows when nothing but a drawing tells the rows apart", () => {
    const { doc, created: [nav] } = tabs();
    const rows = doc.nodes[nav!]!.children;
    const linked = apply(doc, rows.map((nodeId, i): LoosePatchOp => ({ op: "set_link", nodeId, linkToArtboardId: ["hero", "side", "hero"][i]! }))).doc;
    const brief = exportBriefHtml(linked, nav!);
    const without = brief.replace(/<!--[^>]*--><a .*?<\/a>/, "");
    const after = apply(linked, [{ op: "replace", nodeId: nav!, node: { html: without } }]).doc;
    expect(after.nodes[nav!]!.children).toEqual(rows.slice(1));
    expect(rows.slice(1).map((id) => after.nodes[id])).toEqual(rows.slice(1).map((id) => linked.nodes[id]));
  });

  it("goes on with a layer whose words change, also if it has no name of its own", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", as: "nav", node: { html: "<nav><a>Inbox</a><a>Debug</a><a>Help</a></nav>" } }, { op: "set_link", find: { text: "Inbox", in: "@nav" }, linkToArtboardId: "hero" }, { op: "toggle", find: { text: "Debug", in: "@nav" }, hidden: true }]).doc;
    const nav = doc.nodes.side!.children[0]!;
    const next = apply(doc, [{ op: "replace", nodeId: nav, node: { html: exportBriefHtml(doc, nav).replace("Inbox", "Mail").replace("Debug", "Debug 2").replace("Help", "Support") } }]).doc;
    expect(next.nodes[nav]!.children).toEqual(doc.nodes[nav]!.children);
    expect(next.nodes[nav]!.children.map((id) => next.nodes[id])).toMatchObject([{ text: "Mail", linkToArtboardId: "hero" }, { text: "Debug 2", hidden: true }, { text: "Support", name: "Support" }]);
  });

  it("keeps what an instance has changed when its component is rewritten", () => {
    const doc = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", nodeId: "@i/a", text: "Mine" }]).doc;
    const next = apply(doc, [{ op: "replace", nodeId: "row", node: { html: exportBriefHtml(doc, "row").replace("First", "Theirs") } }]).doc;
    const copy = next.nodes[next.nodes.side!.children[0]!]!;
    expect([next.nodes.a!.text, ...copy.children.map((id) => next.nodes[id]!.text)]).toEqual(["Theirs", "Mine", "Second"]);
  });

  it("refuses an insert that could mean several parents, and leaves the state with a place that becomes an instance", () => {
    for (const more of [{ all: true }, { parentId: "side" }]) expect(refusal(sampleDoc(), [{ op: "insert", find: "Row", node: { tag: "p" }, ...more }]).code).toBe("invalid_op");
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: ICON } }, { op: "create_component", find: "Bell" }, { op: "toggle", nodeId: "a", hidden: true }, { op: "set_link", nodeId: "a", linkToArtboardId: "side" }]).doc;
    const { doc: next, created: [id] } = apply(doc, [{ op: "replace", nodeId: "a", node: { html: '<use-layer name="Bell"/>' } }]);
    expect(next.nodes[id!]).toMatchObject({ hidden: true, linkToArtboardId: "side", instanceOf: doc.nodes.side!.children[0], overrides: ["hidden", "linkToArtboardId", "transition"] });
  });

  it("moves a list together, also inside its own parent", () => {
    const made = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "x", tag: "div", children: ["c1", "c2", "c3", "y1", "y2"].map((id) => ({ id, tag: "p" })) } }]).doc;
    const order = (nodeIds: string[], index: number) => apply(made, [{ op: "move", nodeIds, parentId: "x", index }]).doc.nodes.x!.children.join(" ");
    expect([order(["c1", "c2", "c3"], 2), order(["c1", "c2", "c3"], 1), order(["y2", "c1"], 0), order(["c2", "y1"], 99)]).toEqual(["y1 y2 c1 c2 c3", "y1 c1 c2 c3 y2", "y2 c1 c2 c3 y1", "c1 c3 y2 c2 y1"]);
  });

  it("looks in the copy that a name means now, and compares with layers as they were when it was given", () => {
    const base = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }]).doc;
    const { doc, created } = apply(base, [
      { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", find: { name: "A", in: "@i/row" }, text: "One" },
      { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", find: { name: "A", in: "@i/row" }, text: "Two" },
    ]);
    expect(created.map((id) => doc.nodes[doc.nodes[id]!.children[0]!]!.text)).toEqual(["One", "Two"]);
    expect(apply(sampleDoc(), [{ op: "duplicate", nodeId: "hero", as: "b" }, { op: "delete", nodeId: "@b/a" }, { op: "update", find: { like: "row", in: "@b" }, name: "Found" }]).found).toHaveLength(1);
    expect(refusal(sampleDoc(), [{ op: "replace", nodeId: "row", node: { html: '<div><p data-name="Title">New</p></div>' } }, { op: "update_text", find: "Title", text: "x" }]).code).toBe("ambiguous");
  });

  it("does not read its own marks in HTML from elsewhere, and says so if HTML cannot hold a part", () => {
    const foreign = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "side", node: { html: '<span data-text="Tooltip" canvas-text="Hidden words"></span>' } }]);
    expect(foreign.doc.nodes[foreign.created[0]!]!.text).toBeUndefined();
    const odd = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "p", tag: "p", children: [{ tag: "div" }] } }]).doc;
    expect(() => exportBriefHtml(odd, "p")).toThrow(/does not allow/);
  });
});

describe("what a third review found", () => {
  const commented = (doc: CanvasDoc, nodeId: string) => addComment(doc, { pageId: "page-1", nodeId }, "Someone", "Look", 1).doc;

  it("does not count an artboard or layer as something inside itself", () => {
    const twins = apply(sampleDoc(), [{ op: "insert", parentId: "page-1", node: { id: "inbox", tag: "div", name: "Inbox", children: [{ id: "label", tag: "p", name: "Inbox", text: "Inbox" }, { id: "box", tag: "div", name: "Box", children: [{ id: "inner", tag: "div", name: "Inner" }] }] } }]).doc;
    for (const where of ["inbox", "Inbox"]) {
      const { doc, found } = apply(twins, [{ op: "delete", find: { name: "Inbox", in: where } }]);
      expect([found, Boolean(doc.nodes.inbox), Boolean(doc.nodes.label)]).toEqual([[{ op: 0, ids: ["label"] }], true, false]);
    }
    expect(apply(twins, [{ op: "update", find: { tag: "div", in: "inbox", nth: 1 }, styles: { gap: 1 } }]).found![0]!.ids).toEqual(["box"]);
    expect(apply(twins, [{ op: "update", find: { tag: "div", in: "box", nth: 1 }, styles: { gap: 1 } }]).found![0]!.ids).toEqual(["inner"]);
    // In a page there are artboards too.
    expect(apply(twins, [{ op: "update", find: { name: "Side", in: "page-1" }, styles: { color: "#ff0000" } }]).found![0]!.ids).toEqual(["side"]);
    const { doc, created: [copy] } = apply(twins, [{ op: "duplicate", nodeId: "inbox", as: "b", name: "Copy" }, { op: "delete", find: { name: "Inbox", in: "@b" } }]);
    expect([doc.nodes[copy!]!.name, doc.nodes[copy!]!.children.length, doc.nodes.inbox!.children.length]).toEqual(["Copy", 1, 2]);
    // A change inside a copy means the copy itself only if nothing in it fits.
    const { doc: titled, created: [holder] } = apply(twins, [{ op: "insert", parentId: "side", node: { html: '<div><use-layer id="label"><set name="Inbox">New</set></use-layer></div>' } }]);
    expect([titled.nodes[titled.nodes[holder!]!.children[0]!]!.text, titled.nodes.label!.text]).toEqual(["New", "Inbox"]);
    expect(apply(twins, [{ op: "insert", parentId: "side", node: { use: "box", set: [{ find: "box", styles: { gap: 2 } }, { find: "inner", styles: { gap: 3 } }] } }]).doc.nodes.box!.styles).toEqual({});
  });

  it("asks when a word is the ID of one layer and the name or text of another", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "save", tag: "button", name: "Send", text: "Send" } }, { op: "insert", parentId: "side", node: { id: "other", tag: "button", name: "save" } }]).doc;
    expect(refusal(doc, [{ op: "delete", find: "save" }])).toMatchObject({ code: "ambiguous", details: { matches: [{ id: "save" }, { id: "other" }] } });
    expect(apply(doc, [{ op: "delete", find: { name: "save" } }]).doc.nodes.save).toBeDefined();
    expect(apply(sampleDoc(), [{ op: "delete", find: "row" }]).doc.nodes.row).toBeUndefined();
    // An ID that is written as one stays one.
    const { doc: next, created: [box] } = apply(doc, [{ op: "insert", parentId: "hero", node: { html: '<div><use-layer id="save"/></div>' } }]);
    expect(next.nodes[next.nodes[box!]!.children[0]!]!.text).toBe("Send");
    expect(refusal(doc, [{ op: "insert", parentId: "hero", node: { html: '<div><use-layer id="nowhere"/></div>' } }])).toMatchObject({ code: "not_found", message: expect.stringContaining("no layer nowhere") });
  });

  it("keeps state, comments and the changes of instances when layers get a box around them", () => {
    const base = apply(sampleDoc(), [
      { op: "toggle", nodeId: "a", hidden: true, locked: true }, { op: "set_link", nodeId: "a", linkToArtboardId: "side" }, { op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", nodeId: "@i/a", text: "Mine" },
    ]).doc;
    const doc = commented(base, "a");
    const brief = exportBriefHtml(doc, "row");
    const button = /<!--[^>]*--><button canvas-id="a".*?<\/button>/.exec(brief)![0];
    for (const inside of [brief.replace(button, `<div data-name="Wrap"><section>${button}</section></div>`), '<div><div data-name="Wrap"><use-layer id="a"/></div><use-layer id="b"/></div>']) {
      const { doc: next, notes } = apply(doc, [{ op: "replace", nodeId: "row", node: { html: inside } }]);
      expect(notes).toBeUndefined();
      expect(next.nodes.a).toMatchObject({ hidden: true, locked: true, linkToArtboardId: "side", text: "First" });
      expect(next.nodes[next.nodes.row!.children[0]!]!.name).toBe("Wrap");
      expect(next.nodes.b!.parentId).toBe("row");
      const instance = next.nodes[next.nodes.side!.children[0]!]!;
      expect(subtreeIds(next.nodes, instance.id).map((id) => next.nodes[id]!.text).filter(Boolean)).toEqual(["Mine", "Second"]);
    }
  });

  it("puts a box around the very layer it replaces", () => {
    const doc = commented(apply(sampleDoc(), [{ op: "toggle", nodeId: "title", hidden: true }, { op: "set_link", nodeId: "row", linkToArtboardId: "side" }]).doc, "title");
    for (const [nodeId, code] of [["title", '<div data-name="Wrap"><use-layer id="title"/></div>'], ["row", '<div data-name="Wrap"><p>New</p><use-layer id="row"/></div>'], ["title", `<div data-name="Wrap">${exportBriefHtml(doc, "title").replace("<h1", '<h1 canvas-id="title"')}</div>`]] as const) {
      const at = doc.nodes.hero!.children.indexOf(nodeId);
      const { doc: next, notes, created: [box] } = apply(doc, [{ op: "replace", nodeId, node: { html: code } }]);
      expect(notes, code).toBeUndefined();
      expect(next.nodes.hero!.children[at]).toBe(box);
      expect(next.nodes[box!]).toMatchObject({ name: "Wrap" });
      expect([next.nodes[box!]!.hidden, next.nodes[box!]!.linkToArtboardId]).toEqual([undefined, undefined]);
      expect({ ...next.nodes[nodeId], parentId: "hero", moves: undefined, edits: undefined }).toEqual({ ...doc.nodes[nodeId], moves: undefined, edits: undefined });
    }
  });

  it("copies a part of a layer that stays whole instead of taking it out", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "hero", node: { id: "out", tag: "div", name: "Out", children: [{ id: "card", tag: "div", name: "Card", children: [{ id: "word", tag: "p", text: "Word" }] }] } }, { op: "create_component", nodeId: "card" }]).doc;
    for (const code of ['<div><use-layer id="word"/><use-layer id="card"/></div>', '<div><use-layer id="card"/><use-layer id="word"/></div>']) {
      const { doc: next } = apply(doc, [{ op: "replace", nodeId: "out", node: { html: code } }]);
      expect(next.nodes.card).toMatchObject({ component: true, children: ["word"], parentId: "out" });
      expect(next.nodes.out!.children.map((id) => next.nodes[id]!.text ?? next.nodes[id]!.name).sort()).toEqual(["Card", "Word"]);
    }
    const twice = apply(doc, [{ op: "replace", nodeId: "out", node: { html: '<div><section><use-layer id="card"/></section><use-layer id="card"/></div>' } }]).doc;
    expect(subtreeIds(twice.nodes, "out").map((id) => [twice.nodes[id]!.component, twice.nodes[id]!.instanceOf].filter(Boolean)).flat().sort()).toEqual(["card", true]);
  });

  it("carries the state over to another tag, and says what is lost for good", () => {
    const doc = commented(apply(sampleDoc(), [{ op: "toggle", nodeId: "a", hidden: true, locked: true }, { op: "toggle", nodeId: "b", locked: true }, { op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", nodeId: "@i/b", text: "Mine" }]).doc, "a");
    const brief = exportBriefHtml(doc, "row");
    const tagged = apply(doc, [{ op: "replace", nodeId: "row", node: { html: brief.replace(/<button canvas-id="a"(.*?)<\/button>/, '<a canvas-id="a"$1</a>') } }]);
    expect(tagged.doc.nodes[tagged.doc.nodes.row!.children[0]!]).toMatchObject({ tag: "a", hidden: true, locked: true });
    expect(tagged.notes).toEqual(['replace removed "A" (a) and with it the place of a comment']);
    expect(apply(doc, [{ op: "replace", nodeId: "row", node: { html: "<div><p>New</p></div>" } }]).notes).toEqual([
      'replace removed "A" (a) and with it that it was hidden, its lock, the place of a comment', 'replace removed "B" (b) and with it its lock, changes in 1 instance',
    ]);
    // A comment is as much of a reason not to guess as a link.
    const plain = commented(sampleDoc(), "a");
    expect(apply(plain, [{ op: "replace", nodeId: "row", node: { html: '<div><button data-name="A">Else</button></div>' } }]).doc.nodes.a).toBeUndefined();
  });

  it("limits how many layers one batch reaches, and takes one turn per change of side", () => {
    const many = (id: string) => ({ id, tag: "div", children: Array.from({ length: 400 }, (_, i) => ({ id: `${id}${i}`, tag: "p", text: "Same" })) });
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: many("x") }]).doc;
    const all = (): LoosePatchOp => ({ op: "update", find: { text: "Same" }, all: true, styles: { color: "#ff0000" } });
    expect(apply(doc, [all(), all()]).changed).toHaveLength(400);
    expect(refusal(doc, [all(), all(), all()])).toMatchObject({ code: "invalid_op", index: 2, message: expect.stringContaining("more than 1000 layers") });
  });

  it("exchanges a part of a text in a component and its instances, in any order", () => {
    const base = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }]).doc;
    const copies = base.nodes.side!.children.map((id) => base.nodes[id]!.children[0]!);
    for (const nodeIds of [["a", ...copies], [...copies, "a"]]) {
      const { doc } = apply(base, [{ op: "update_text", nodeIds, old: "First", text: "1st" }]);
      expect(["a", ...copies].map((id) => doc.nodes[id]!.text)).toEqual(["1st", "1st", "1st"]);
    }
  });

  it("links a copy to another copy of the same batch, and takes a text with @ for a text", () => {
    const { doc, created: [b, c] } = apply(sampleDoc(), [{ op: "duplicate", nodeId: "side", as: "b" }, { op: "duplicate", nodeId: "row", parentId: "hero", linkToArtboardId: "@b" }, { op: "insert", parentId: "side", node: { id: "who", tag: "p", text: "@sam" } }, { op: "update", find: "@sam", styles: { color: "#ff0000" } }, { op: "update", find: { text: "@sam", in: "Side" }, styles: { gap: 1 } }]);
    expect(doc.nodes[c!]!.linkToArtboardId).toBe(b);
    expect(doc.nodes.who!.styles).toEqual({ color: "#ff0000", gap: "1px" });
    expect(refusal(sampleDoc(), [{ op: "delete", nodeId: "@sam" }]).message).toContain('as: "sam"');
  });

  it("refuses a malformed search or reference with a word about it", () => {
    for (const find of [null, 5, [], { name: 5 }, { text: "First", in: 5 }, { like: {} }, { name: "A", nth: "1" }]) {
      expect(refusal(sampleDoc(), [{ op: "delete", find: find as never }]).code, JSON.stringify(find)).toBe("invalid_op");
    }
    for (const node of [{ use: null }, { use: 5 }, { use: { name: 5 } }, { use: { text: "First", in: 5 } }, { use: "row", set: 5 }, { use: "row", set: [null] }, { use: "row", set: [{ find: null }] }, { use: "row", set: [{ find: "a", text: 5 }] }, { use: "row", styles: "color:red" }, { use: "row", name: {} }]) {
      expect(refusal(sampleDoc(), [{ op: "insert", parentId: "side", node: node as never }]).code, JSON.stringify(node)).toBe("invalid_op");
    }
  });
});

describe("what the same reviewer found in the fixes", () => {
  it("refuses to change every match if one of them is only the ID", () => {
    const doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "save", tag: "form", name: "Payment form" } }, { op: "insert", parentId: "side", node: { tag: "button", text: "save" } }]).doc;
    expect(refusal(doc, [{ op: "delete", find: "save", all: true }])).toMatchObject({ code: "ambiguous", details: { total: 2 } });
    const { message } = refusal(doc, [{ op: "delete", find: "save" }]);
    expect([message.includes("Use nodeId"), message.includes("all: true")]).toEqual([true, false]);
    expect(Object.keys(apply(doc, [{ op: "delete", find: { text: "save" }, all: true }]).doc.nodes)).toContain("save");
  });

  it("lets a layer take the place of the box around it, with all it has", () => {
    const base = apply(sampleDoc(), [
      { op: "insert", parentId: "row", node: { id: "box", tag: "div", name: "Box", children: [{ id: "in", tag: "p", name: "In", text: "First" }, { id: "gone", tag: "p", text: "Gone" }] } }, { op: "toggle", nodeId: "in", hidden: true }, { op: "set_link", nodeId: "box", linkToArtboardId: "side" },
      { op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i" }, { op: "update_text", nodeId: "@i/in", text: "Mine" },
    ]).doc;
    for (const html of ['<use-layer id="in"/>', '<p canvas-id="in" data-name="In">First</p>']) {
      const { doc, notes, created } = apply(base, [{ op: "replace", nodeId: "box", node: { html }, as: "x" }, { op: "rename", nodeId: "@x", name: "Kept" }]);
      expect([notes, created]).toEqual([undefined, []]);
      expect(doc.nodes.row!.children).toEqual(["a", "b", "in"]);
      // The place keeps its link, and the layer its own state.
      expect(doc.nodes.in).toMatchObject({ name: "Kept", hidden: true, linkToArtboardId: "side", parentId: "row" });
      expect(doc.nodes.gone).toBeUndefined();
      expect(subtreeIds(doc.nodes, doc.nodes.side!.children[0]!).map((id) => doc.nodes[id]!.text).filter(Boolean)).toEqual(["First", "Second", "Mine"]);
    }
    const same = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "out", tag: "div", name: "Out", children: [{ id: "core", tag: "div", name: "Core", children: [{ id: "word", tag: "p", text: "Word" }] }] } }]).doc;
    const { doc } = apply(same, [{ op: "replace", nodeId: "out", node: { html: '<div canvas-id="core" data-name="Core"><p>Word</p></div>' } }]);
    expect([doc.nodes.side!.children, doc.nodes.core!.children, doc.nodes.out]).toEqual([["core"], ["word"], undefined]);
    // Under another tag it is a new layer, or what the box was. Its state goes along.
    for (const [html, id] of [['<div canvas-id="in">First</div>', "box"], ['<section canvas-id="in">First</section>', undefined]] as const) {
      const other = apply(base, [{ op: "replace", nodeId: "box", node: { html }, as: "x" }, { op: "rename", nodeId: "@x", name: "Kept" }]).doc;
      const last = other.nodes.row!.children.at(-1)!;
      expect(other.nodes[last]).toMatchObject({ name: "Kept", hidden: true, linkToArtboardId: "side" });
      if (id) expect(last).toBe(id);
    }
    const both = apply(base, [{ op: "set_link", nodeId: "in", linkToArtboardId: "hero" }]).doc;
    const taken = apply(both, [{ op: "replace", nodeId: "box", node: { html: '<use-layer id="in"/>' } }]);
    // Nothing gives way if the layer goes on inside, or the box does.
    for (const html of ['<div canvas-id="in"><use-layer id="in"/></div>', '<section canvas-id="in"><use-layer id="in"/></section>', '<section canvas-id="in"><use-layer id="box"/></section>']) expect([html, apply(both, [{ op: "replace", nodeId: "box", node: { html } }]).notes]).toEqual([html, undefined]);
    for (const html of ['<div canvas-id="in">First</div>', '<section canvas-id="in">First</section>']) expect(apply(both, [{ op: "replace", nodeId: "box", node: { html } }]).notes?.join()).toContain('the link of "In" (in) took the place');
    expect([taken.doc.nodes.in!.linkToArtboardId, taken.notes]).toEqual(["hero", ['the link of "In" (in) took the place of the one of "Box" (box)']]);
  });

  it("puts a box around a component and around an instance", () => {
    const base = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }]).doc;
    const instance = base.nodes.side!.children[0]!;
    for (const nodeId of ["row", instance]) {
      const { doc, notes, created: [box] } = apply(base, [{ op: "replace", nodeId, node: { html: `<div data-name="Wrap"><use-layer id="${nodeId}"/></div>` } }, { op: "update_text", nodeId: "a", text: "New" }]);
      expect(notes).toBeUndefined();
      expect(doc.nodes[nodeId]).toMatchObject({ parentId: box, ...(nodeId === "row" ? { component: true } : { instanceOf: "row" }) });
      expect(doc.nodes[doc.nodes[instance]!.children[0]!]!.text).toBe("New");
    }
    expect(refusal(base, [{ op: "replace", nodeId: instance, node: { html: "<div></div>" } }]).message).toContain("an instance looks like its component");
    const held = apply(base, [{ op: "insert", parentId: "hero", node: { id: "holder", tag: "div", children: [{ id: "old", tag: "p" }] } }, { op: "move", nodeId: instance, parentId: "holder" }]).doc;
    expect(apply(held, [{ op: "replace", nodeId: "holder", node: { html: `<div><div canvas-id="${instance}"><p>Plain</p></div></div>` } }]).notes?.join()).toContain("its tie to the component");
    expect(refusal(base, [{ op: "replace", nodeId: base.nodes[instance]!.children[0]!, node: { html: "<div></div>" } }]).message).toContain("detach the instance");
  });

  it("deletes and copies many layers of a large document without bringing its components up to date each time", () => {
    const rows = (id: string) => ({ id, tag: "div", children: Array.from({ length: 1000 }, (_, i) => ({ tag: "p", text: i < 400 ? id : `Text ${i}` })) });
    let doc = apply(sampleDoc(), [{ op: "create_component", nodeId: "row" }, ...Array.from({ length: 60 }, (): LoosePatchOp => ({ op: "instantiate_component", nodeId: "row", parentId: "side" }))]).doc;
    for (let i = 0; i < 8; i += 1) doc = apply(doc, [{ op: "insert", parentId: "page-1", node: rows(`x${i}`) }]).doc;
    const start = performance.now();
    expect(Object.keys(doc.nodes).length - Object.keys(apply(doc, [{ op: "delete", find: { text: "x1" }, all: true }, { op: "delete", find: { text: "x2" }, all: true }]).doc.nodes).length).toBe(800);
    expect(apply(doc, [{ op: "duplicate", find: { text: "x3" }, all: true }]).created).toHaveLength(400);
    // It took more than ten seconds.
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

/** What `brief` says must lead back to the same layers, whatever they hold: links, states, comments, components. */
it.each(Array.from({ length: 120 }, (_, seed) => seed))("brief HTML sent back changes only what was changed in it (seed %i)", (seed) => {
  let state = seed * 104729 + 7;
  const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
  const words = ["Inbox", "Save", "", "Two\nlines", " blank ", "a < b & c"];
  const tree = (depth: number): LayerTreeInput => {
    const kind = random(depth > 2 ? 2 : 6);
    if (kind === 0) return { tag: ["a", "span", "button", "pre"][random(4)]!, text: words[random(words.length)]!, ...(random(3) === 0 ? { name: `Name ${random(3)}` } : {}), ...(random(4) === 0 ? { attrs: { "aria-label": ["Close", "Inbox"][random(2)]! } } : {}) };
    if (kind === 1) return { tag: "svg", attrs: { viewBox: "0 0 8 8" }, children: [{ tag: "path", attrs: { d: `M0 ${random(3)}h8` } }] };
    return { tag: ["div", "section"][random(2)]!, styles: random(2) ? { display: "flex", gap: random(9) } : {}, ...(random(3) === 0 ? { name: `Box ${random(3)}` } : {}), children: Array.from({ length: 1 + random(4) }, () => tree(depth + 1)) };
  };
  let doc = apply(sampleDoc(), [{ op: "insert", parentId: "side", node: { id: "box", tag: "div", name: "Box", children: Array.from({ length: 3 }, () => tree(0)) } }]).doc;
  const inside = () => subtreeIds(doc.nodes, "box").slice(1);
  const attempt = (op: LoosePatchOp) => {
    try {
      doc = applyLayerPatches(doc, [op]).doc;
    } catch (error) {
      expect(error).toBeInstanceOf(PatchError);
    }
  };
  for (let i = 0; i < 6; i += 1) {
    const nodeId = inside()[random(inside().length)]!;
    attempt([{ op: "toggle", nodeId, hidden: true }, { op: "toggle", nodeId, locked: true }, { op: "set_link", nodeId, linkToArtboardId: "hero" }, { op: "create_component", nodeId }, { op: "instantiate_component", nodeId, parentId: "hero" }, { op: "instantiate_component", nodeId, parentId: "box" }][random(6)] as LoosePatchOp);
  }
  const send = (html: string) => apply(doc, [{ op: "replace", nodeId: "box", node: { html } }]).doc;
  const brief = exportBriefHtml(doc, "box");
  expect(send(brief).nodes).toEqual(doc.nodes);

  // The same change by ID is what the HTML has to come to. Layers that are equal in everything may stand in for each other.
  const text = inside().find((id) => doc.nodes[id]!.text === "Save" && !instanceRoot(doc, id) && !insideMaster(doc, id));
  if (text && brief.split("Save").length === 2) {
    const expected = apply(doc, [{ op: "update_text", nodeId: text, text: "Changed" }]).doc;
    const got = send(brief.replace("Save", "Changed"));
    expect(got.nodes[text]).toMatchObject({ text: "Changed", ...(doc.nodes[text]!.linkToArtboardId ? { linkToArtboardId: "hero" } : {}) });
    expect(html(got, "box")).toBe(html(expected, "box"));
  }
});
/** Names are looked up before the batch. So it does the same as its operations with IDs, sent one by one. */
it.each(Array.from({ length: 150 }, (_, seed) => seed))("a batch with names does the same as single edits with IDs (seed %i)", (seed) => {
  let state = seed * 7919 + 1;
  const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
  const doc = apply(sampleDoc(), [
    { op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side", as: "i", name: "Copy" }, { op: "insert", parentId: "page-1", node: { id: "third", tag: "div", name: "Third" } },
    { op: "rename", nodeId: "@i/a", name: "Copied A" }, { op: "rename", nodeId: "@i/b", name: "Copied B" },
  ]).doc;
  const idOf = (name: string) => Object.values(doc.nodes).find((node) => node.name === name)!.id;
  const names = ["A", "B", "Title", "Row", "Copy", "Copied A", "Copied B"];
  const pairs = Array.from({ length: 6 + random(10) }, (_, i): [byName: LoosePatchOp, byId: LoosePatchOp] => {
    const name = names[random(names.length)]!;
    const styles = { color: `#0000${10 + random(80)}` };
    const both = (op: Partial<LoosePatchOp> & Pick<LoosePatchOp, "op">): [LoosePatchOp, LoosePatchOp] => [{ ...op, find: name }, { ...op, nodeId: idOf(name) }];
    const same = (op: LoosePatchOp): [LoosePatchOp, LoosePatchOp] => [op, op];
    return [
      () => both({ op: "update_text", text: `Text ${i}` }), () => both({ op: "update", styles, hidden: random(2) === 0 }), () => both({ op: "delete" }), () => both({ op: "rename", name: `Renamed ${i}` }),
      () => both({ op: "replace", node: { html: `<button data-name="Again" style="color:#123456">Again ${i}</button>` } }),
      () => same({ op: "insert", parentId: "row", node: { html: `<p data-name="New ${i}">New ${i}</p>` } }),
      () => same({ op: "insert", parentId: "third", node: { html: `<div><use-layer id="row" rename="Used ${i}"><set id="b" style="color:#00ff00">Used ${i}</set></use-layer></div>` } }),
    ][random(7)]!() as [LoosePatchOp, LoosePatchOp];
  });
  const look = (at: CanvasDoc) => ["hero", "side", "third"].map((id) => html(at, id));
  let single: CanvasDoc = doc;
  const fitting: LoosePatchOp[] = [];
  const attempt = (at: CanvasDoc, ops: LoosePatchOp[]): CanvasDoc | PatchError => {
    try {
      return applyLayerPatches(at, ops, { references: true }).doc;
    } catch (error) {
      if (error instanceof PatchError) return error;
      throw error;
    }
  };
  for (const [byName, byId] of pairs) {
    const [next, batch] = [attempt(single, [byId]), attempt(doc, [...fitting, byName])];
    // After a copy of the row there are two layers of one name, and a batch must not guess which one is meant.
    const isDoubled = JSON.stringify(fitting).includes("use-layer") && typeof byName.find === "string";
    if (batch instanceof PatchError && batch.code === "ambiguous" && isDoubled) continue;
    expect(batch instanceof PatchError).toBe(next instanceof PatchError);
    if (next instanceof PatchError) continue;
    single = next;
    fitting.push(byName);
  }
  expect(look(apply(doc, fitting).doc)).toEqual(look(single));
});

/** Whatever boxes new content puts around layers of the old one, each goes on once, with all that is in it. */
it.each(Array.from({ length: 80 }, (_, seed) => seed))("layers that new content names stay whole (seed %i)", (seed) => {
  let state = seed * 7919 + 13;
  const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
  let next = 0;
  const tree = (depth: number): LayerTreeInput => {
    const id = `k${next++}`;
    return depth > 2 || random(3) === 0 ? { id, tag: "p", text: `Text ${id}` } : { id, tag: "div", name: `Box ${random(3)}`, children: Array.from({ length: 1 + random(3) }, () => tree(depth + 1)) };
  };
  const isMaster = seed % 2 === 0;
  let doc = apply(sampleDoc(), [{ op: "insert", parentId: "hero", node: { id: "box", tag: "div", name: "Box", children: Array.from({ length: 3 }, () => tree(0)) } }]).doc;
  const inside = subtreeIds(doc.nodes, "box").slice(1);
  for (const nodeId of inside) if (random(4) === 0) doc = apply(doc, [random(2) ? { op: "toggle", nodeId, hidden: true, locked: random(2) === 0 } : { op: "set_link", nodeId, linkToArtboardId: "side" }]).doc;
  if (isMaster) {
    doc = apply(doc, [{ op: "create_component", nodeId: "box" }, { op: "instantiate_component", nodeId: "box", parentId: "side", as: "i" }]).doc;
    for (const copy of Object.values(doc.nodes)) if (copy.sourceId && copy.text && random(3) === 0) doc = apply(doc, [{ op: "update_text", nodeId: copy.id, text: `Mine ${copy.sourceId}` }]).doc;
  }
  const words = (of: CanvasDoc, id: string) => JSON.stringify(subtreeIds(of.nodes, id).map((item) => { const { name, text, hidden, locked, linkToArtboardId } = of.nodes[item]!; return [name, text, hidden, locked, linkToArtboardId]; }));
  const copyOf = (of: CanvasDoc, id: string) => Object.values(of.nodes).find((node) => node.sourceId === id);

  const wanted = inside.filter(() => random(3) === 0);
  const code = (ids: string[], depth: number): string => {
    if (ids.length === 0) return "<p>New</p>";
    const cut = random(ids.length + 1);
    const box = (list: string[]) => `<${["div", "section"][random(2)]!}>${code(list, depth + 1)}</${"x"}>`;
    return depth > 3 ? ids.map((id) => `<use-layer id="${id}"></use-layer>`).join("") : [ids.slice(0, cut), ids.slice(cut)].map((list) => (random(2) || list.length === 0 ? list.map((id) => `<use-layer id="${id}"></use-layer>`).join("") : box(list).replace(/^<(\w+)>(.*)<\/x>$/s, "<$1>$2</$1>"))).join("");
  };
  const wrapper = isMaster || random(2) ? "div" : "section";
  const html = `<${wrapper}>${code([...wanted].sort(() => random(3) - 1), 0) || "<p>New</p>"}</${wrapper}>`;
  const { doc: after } = apply(doc, [{ op: "replace", nodeId: "box", node: { html } }]);
  const isPart = (id: string) => wanted.some((other) => other !== id && subtreeIds(doc.nodes, other).includes(id));
  for (const id of wanted) {
    expect(words(after, id), `${id} in ${html}`).toBe(words(doc, id));
    if (!isMaster || isPart(id)) continue;
    expect(words(after, copyOf(after, id)!.id), `the copy of ${id} in ${html}`).toBe(words(doc, copyOf(doc, id)!.id));
  }
});
