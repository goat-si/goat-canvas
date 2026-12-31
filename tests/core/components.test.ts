import { describe, expect, it } from "vitest";
import { diffDocs, replay } from "../../src/core/history.ts";
import { addPage, createDoc } from "../../src/core/pages.ts";
import { applyLayerPatches, PatchError } from "../../src/core/patch.ts";
import { composeFrames, parseFrame, serializeFrame } from "../../src/core/records.ts";
import type { CanvasDoc, LayerPatchOp } from "../../src/core/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

function linked() {
  const { doc, created } = applyLayerPatches(sampleDoc(), [
    { op: "create_component", nodeId: "row" },
    { op: "instantiate_component", nodeId: "row", parentId: "side" },
  ]);
  const root = created[0]!;
  return { doc, root, first: doc.nodes[root]!.children[0]!, second: doc.nodes[root]!.children[1]! };
}

const frame = (doc: CanvasDoc, id: string) => parseFrame(serializeFrame(doc, id)!)!;

describe("component patches", () => {
  it("rejects bad targets, recursive copies, nesting and structural edits inside an instance atomically", () => {
    const { doc, root, first } = linked();
    const before = structuredClone(doc);
    const bad: LayerPatchOp[] = [
      { op: "instantiate_component", nodeId: "hero", parentId: "side" },
      { op: "instantiate_component", nodeId: "row", parentId: "row" },
      { op: "instantiate_component", nodeId: "row", parentId: root },
      { op: "instantiate_component", nodeId: "row", parentId: "page-1" },
      { op: "instantiate_component", nodeId: "row", parentId: "side", index: NaN },
      { op: "create_component", nodeId: "hero" },
      { op: "create_component", nodeId: "a" },
      { op: "create_component", nodeId: root },
      { op: "detach_instance", nodeId: "row" },
      { op: "delete", nodeId: first },
      { op: "move", nodeId: first, parentId: "hero" },
      { op: "move", nodeId: root, parentId: "row" },
      { op: "move", nodeId: "title", parentId: root },
      { op: "duplicate", nodeId: root, parentId: "row" },
      { op: "duplicate", nodeId: first },
      { op: "insert", parentId: root, node: { tag: "div" } },
      { op: "set_link", nodeId: root, linkToArtboardId: "title" },
      { op: "set_link", nodeId: root, linkToArtboardId: "constructor" },
      { op: "set_link", nodeId: root, linkToArtboardId: "side", transition: "zoom" } as unknown as LayerPatchOp,
    ];
    for (const op of bad) {
      expect(() => apply(doc, [{ op: "delete", nodeId: "b" }, op]), JSON.stringify(op)).toThrow(PatchError);
    }
    expect(doc).toEqual(before);
  });

  it("retains per-property overrides, instance placement and stable IDs across a master restructure", () => {
    const { doc, root, first, second } = linked();
    const local = apply(doc, [
      { op: "update_style", nodeId: root, styles: { left: 37, position: "absolute" } },
      { op: "update_text", nodeId: first, text: "Local" },
      { op: "toggle", nodeId: first, hidden: true },
      { op: "update_style", nodeId: first, styles: { background: "blue" } },
      { op: "update_attrs", nodeId: first, attrs: { title: "Tooltip" } },
    ]);
    const result = applyLayerPatches(local, [
      { op: "update_text", nodeId: "a", text: "Global" },
      { op: "update_style", nodeId: "a", styles: { background: "red", color: "green" } },
      { op: "update_attrs", nodeId: "a", attrs: { title: "Master", "aria-label": "Go" } },
      { op: "toggle", nodeId: "a", locked: true },
      { op: "update_style", nodeId: "row", styles: { gap: 11, left: 20 } },
      { op: "insert", parentId: "row", node: { id: "group", tag: "div" } },
      { op: "move", nodeId: "a", parentId: "group" },
      { op: "delete", nodeId: "b" },
    ]);
    expect([...result.frames].sort()).toEqual(["hero", "side"]);
    const next = result.doc;
    expect(next.nodes[root]).toMatchObject({ instanceOf: "row", styles: { gap: "11px", left: "37px" } });
    const group = next.nodes[root]!.children[0]!;
    expect(next.nodes[group]).toMatchObject({ sourceId: "group", children: [first] });
    expect(next.nodes[first]).toMatchObject({
      sourceId: "a", text: "Local", hidden: true, locked: true, parentId: group,
      styles: { "background-color": "blue", color: "green" }, attrs: { title: "Tooltip", "aria-label": "Go" },
      overrides: ["attrs.title", "hidden", "styles.background-color", "text"],
    });
    expect(next.nodes[second]).toBeUndefined();
    expect(next.frames.side!.rev).toBe(local.frames.side!.rev + 1);
    expect(treeProblems(next)).toEqual([]);
  });

  it("detaches in place, including when deleting the artboard that holds the master", () => {
    const { doc, root, first } = linked();
    const local = apply(doc, [{ op: "update_text", nodeId: first, text: "Local" }]);
    for (const op of [{ op: "detach_instance", nodeId: root }, { op: "delete", nodeId: "hero" }] as const) {
      const next = apply(local, [op]);
      expect(next.nodes[first]!.text).toBe("Local");
      expect(next.nodes[root]).not.toHaveProperty("instanceOf");
      expect(next.nodes[first]).not.toHaveProperty("sourceId");
      expect(next.nodes[first]).not.toHaveProperty("overrides");
      expect(apply(next, [{ op: "delete", nodeId: first }]).nodes[first]).toBeUndefined();
      expect(replay(next, diffDocs(local, next, "Detach")!, "back").doc!.nodes[first]!.sourceId).toBe("a");
    }
  });

  it("instantiates frames on pages or inside other frames, keeping local positions and individual size edits", () => {
    const { doc, created } = applyLayerPatches(sampleDoc(), [
      { op: "create_component", nodeId: "hero" },
      { op: "instantiate_component", nodeId: "hero", parentId: "page-1", index: 1 },
      { op: "instantiate_component", nodeId: "hero", parentId: "side" },
    ]);
    const copy = created[0]!;
    expect(doc.pages[0]!.frameIds).toEqual(["hero", copy, "side"]);
    expect(doc.frames[copy]).toMatchObject({ width: 800, height: 600, rev: 1 });
    const next = apply(doc, [
      { op: "update_style", nodeId: copy, styles: { left: 90, width: 400 } },
      { op: "update_style", nodeId: "hero", styles: { left: -10, width: 720, height: 500 } },
    ]);
    expect(next.frames[copy]).toMatchObject({ x: 90, width: 400, height: 500 });
    expect(next.nodes[created[1]!]!.styles).toMatchObject({ width: "720px", height: "500px" });
    expect(treeProblems(next)).toEqual([]);
  });
});

describe("linked frame records", () => {
  it("ignores invalid metadata, edits and roles on ordinary nodes without changing content", () => {
    const doc = sampleDoc();
    const raw = JSON.parse(serializeFrame(doc, "hero")!);
    const damaged = raw.nodes.map((node: { id: string }) => ({
      ...node, component: "true", sourceId: node.id, instanceOf: "constructor", overrides: ["hidden", 1, "bad"],
      linkToArtboardId: "https://example.invalid/", transition: "slide", edits: { "overrides.bad": "1.a-1", component: "no" },
    }));
    const record = parseFrame(JSON.stringify({ ...raw, nodes: damaged }));
    expect(record).toEqual(frame(doc, "hero"));
    expect(raw.v).toBe(1);
    expect(serializeFrame(doc, "hero")).not.toMatch(/component|instanceOf|sourceId|overrides|transition|linkToArtboardId/);
  });

  it("loads either half first without losing local values, writing back, or inventing non-repeatable IDs", () => {
    const { doc, first, root } = linked();
    const local = apply(doc, [
      { op: "update_text", nodeId: first, text: "Override" },
      { op: "set_link", nodeId: first, linkToArtboardId: "hero", transition: "slide" },
    ]);
    const side = frame(local, "side");
    expect(side.nodes[first]).toEqual(local.nodes[first]);
    const partial = composeFrames(createDoc(), [side]);
    expect(partial.doc.nodes[root]!.instanceOf).toBe("row");
    expect(apply(partial.doc, [{ op: "update_text", nodeId: first, text: "Still editable" }]).nodes[first]!.text).toBe("Still editable");
    const updated = apply(doc, [
      { op: "update_text", nodeId: "b", text: "From a later master" },
      { op: "insert", parentId: "row", node: { tag: "button", id: "extra", text: "New" } },
    ]);
    const hero = frame(updated, "hero");
    const all = composeFrames(partial.doc, [hero]);
    expect(all.mixed.size).toBe(0);
    expect(all.doc.nodes[first]).toMatchObject({ text: "Override", linkToArtboardId: "hero", transition: "slide" });
    const children = all.doc.nodes[root]!.children;
    expect(children.map((id) => all.doc.nodes[id]!.text)).toEqual(["Override", "From a later master", "New"]);
    expect(children).toEqual(updated.nodes[root]!.children);
    expect(composeFrames(createDoc(), [hero, side]).doc.nodes).toEqual(all.doc.nodes);
    expect(side.nodes[root]!.children).toHaveLength(2);
    expect(treeProblems(all.doc)).toEqual([]);
  });

  it("copies an entire page with forward, backward and external navigation and component references", () => {
    const { doc, root, first } = linked();
    const added = addPage(doc);
    const source = apply(added.doc, [
      { op: "insert", parentId: added.pageId, node: { id: "other", tag: "div" } },
      { op: "set_link", nodeId: "a", linkToArtboardId: "side", transition: "fade" },
      { op: "set_link", nodeId: "side", linkToArtboardId: "hero" },
      { op: "set_link", nodeId: root, linkToArtboardId: "other" },
    ]);
    const { doc: next, created } = applyLayerPatches(source, [
      { op: "duplicate", nodeId: "hero", parentId: added.pageId },
      { op: "duplicate", nodeId: "side", parentId: added.pageId },
    ]);
    const [hero, side] = [created[0]!, created[1]!];
    const master = next.nodes[hero]!.children[1]!;
    const instance = next.nodes[side]!.children[0]!;
    const button = next.nodes[master]!.children[0]!;
    const child = next.nodes[instance]!.children[0]!;
    expect(next.nodes[instance]).toMatchObject({ instanceOf: master, linkToArtboardId: "other" });
    expect(next.nodes[child]).toMatchObject({ sourceId: button, linkToArtboardId: side, transition: "fade" });
    expect(next.nodes[side]).toMatchObject({ linkToArtboardId: hero, transition: "instant" });
    const edited = apply(next, [{ op: "update_text", nodeId: button, text: "Independent" }]);
    expect(edited.nodes[child]!.text).toBe("Independent");
    expect(edited.nodes[first]!.text).toBe("First");
    expect(treeProblems(edited)).toEqual([]);
  });

  it("versions and clears prototype links with undo and redo and on deletion of a local target", () => {
    const { doc, first } = linked();
    const link = apply(doc, [{ op: "set_link", nodeId: first, linkToArtboardId: "hero", transition: "fade" }]);
    const unlink = apply(link, [{ op: "set_link", nodeId: first, linkToArtboardId: null }]);
    const entry = diffDocs(link, unlink, "Unlink")!;
    const undo = replay(unlink, entry, "back").doc!;
    expect(undo.nodes[first]).toMatchObject({ linkToArtboardId: "hero", transition: "fade" });
    expect(replay(undo, entry, "forward").doc!.nodes[first]).not.toHaveProperty("transition");
    expect(apply(link, [{ op: "delete", nodeId: "hero" }]).nodes[first]).not.toHaveProperty("linkToArtboardId");
  });

  it("undoes only the local override after a concurrent edit, following the newest master on the released key", () => {
    const { doc, first } = linked();
    const local = apply(doc, [{ op: "update_style", nodeId: first, styles: { color: "red", width: 40 } }]);
    const change = diffDocs(doc, local, "Style")!;
    const concurrent = apply(local, [
      { op: "update_style", nodeId: "a", styles: { color: "green" } },
      { op: "update_text", nodeId: first, text: "Other writer" },
      { op: "update_style", nodeId: first, styles: { width: 60 } },
    ]);
    const undo = replay(concurrent, change, "back").doc!;
    expect(undo.nodes[first]).toMatchObject({ text: "Other writer", styles: { color: "green", width: "60px" }, overrides: ["styles.width", "text"] });
    const redo = replay(undo, change, "forward").doc!;
    expect(redo.nodes[first]).toMatchObject({ text: "Other writer", styles: { color: "red", width: "60px" }, overrides: ["styles.color", "styles.width", "text"] });
  });
});

describe("component boundaries", () => {
  it("ignores orphaned, nested and contradictory roles and keeps a malformed instance editable", () => {
    const raw = JSON.parse(serializeFrame(sampleDoc(), "hero")!);
    const roles = {
      hero: { component: true },
      row: { component: true },
      title: { sourceId: "missing", overrides: ["text"] },
      a: { component: true, instanceOf: "row" },
      b: { instanceOf: "hero" },
    };
    const nodes = raw.nodes.map((node: { id: keyof typeof roles }) => ({ ...node, ...roles[node.id] }));
    const stored = parseFrame(JSON.stringify({ ...raw, nodes }))!;
    expect(stored.nodes.hero!.component).toBe(true);
    expect(stored.nodes.row!.component).toBeUndefined();
    expect(stored.nodes.title!.sourceId).toBeUndefined();
    expect(stored.nodes.a!.component).toBeUndefined();
    expect(stored.nodes.b!.instanceOf).toBeUndefined();
    const repaired = composeFrames(createDoc(), [stored]).doc;
    expect(apply(repaired, [{ op: "delete", nodeId: "title" }]).nodes.title).toBeUndefined();
  });

  it("keeps local root placement when the group moves and supports overriding a removed style or false toggle", () => {
    const start = apply(sampleDoc(), [
      { op: "update_style", nodeId: "row", styles: { position: "absolute", left: 23 } },
      { op: "update_style", nodeId: "a", styles: { color: "red", "-webkit-line-clamp": 2 } },
      { op: "toggle", nodeId: "a", hidden: true },
    ]);
    const { doc, created } = applyLayerPatches(start, [
      { op: "create_component", nodeId: "row" },
      { op: "instantiate_component", nodeId: "row", parentId: "side" },
    ]);
    const root = created[0]!;
    const child = doc.nodes[root]!.children[0]!;
    const next = apply(doc, [
      { op: "toggle", nodeId: child, hidden: false },
      { op: "update_style", nodeId: child, styles: { color: null, "-webkit-line-clamp": 3 } },
      { op: "update_style", nodeId: "row", styles: { left: 99 } },
      { op: "update_style", nodeId: "a", styles: { color: "green", "-webkit-line-clamp": 4 } },
    ]);
    expect(next.nodes[root]!.styles.left).toBe("23px");
    const loaded = composeFrames(createDoc(), [frame(next, "hero"), frame(next, "side")]).doc;
    expect(loaded.nodes[child]!.styles).toEqual({ "-webkit-line-clamp": "3" });
    expect(loaded.nodes[child]!.hidden).toBeUndefined();
  });

  it("keeps concurrent overrides of different fields and prioritizes the local text over a propagated master edit", () => {
    const { doc, first } = linked();
    const left = apply({ ...doc, author: "aaa" }, [{ op: "update_text", nodeId: first, text: "Local" }]);
    const right = apply({ ...doc, author: "zzz" }, [
      { op: "toggle", nodeId: first, hidden: true },
      { op: "update_text", nodeId: "a", text: "New master" },
    ]);
    for (const pair of [[left, right], [right, left]]) {
      const loaded = composeFrames(createDoc(), [frame(right, "hero"), ...pair.map((part) => frame(part, "side"))]).doc;
      expect(loaded.nodes[first]).toMatchObject({ text: "Local", hidden: true, overrides: ["hidden", "text"] });
    }
  });

  it("does not silently lose a text override if a master becomes a container", () => {
    const { doc, first } = linked();
    const local = apply(doc, [{ op: "update_text", nodeId: first, text: "Local" }]);
    expect(() => apply(local, [
      { op: "update_text", nodeId: "a", text: "" },
      { op: "insert", parentId: "a", node: { tag: "span", text: "Child" } },
    ])).toThrow(PatchError);
    expect(local.nodes[first]!.text).toBe("Local");
  });
});

it("respects a newer local frame dimension when undoing a size override", () => {
  const { doc, created } = applyLayerPatches(sampleDoc(), [
    { op: "create_component", nodeId: "hero" },
    { op: "instantiate_component", nodeId: "hero", parentId: "page-1" },
  ]);
  const id = created[0]!;
  const mine = apply(doc, [{ op: "update_style", nodeId: id, styles: { width: 200, height: 300 } }]);
  const theirs = apply(mine, [{ op: "update_style", nodeId: id, styles: { width: 400 } }]);
  const undo = replay(theirs, diffDocs(doc, mine, "Resize")!, "back").doc!;
  expect(undo.frames[id]).toMatchObject({ width: 400, height: 600 });
  expect(undo.nodes[id]!.overrides).toEqual(["styles.width"]);
});

it("undoing creation of a master detaches an instance another writer made since", () => {
  const start = sampleDoc();
  const mine = apply(start, [{ op: "create_component", nodeId: "row" }]);
  const { doc, created } = applyLayerPatches(mine, [{ op: "instantiate_component", nodeId: "row", parentId: "side" }]);
  const undo = replay(doc, diffDocs(start, mine, "Master")!, "back").doc!;
  const root = undo.nodes[created[0]!]!;
  expect(root.instanceOf).toBeUndefined();
  expect(undo.nodes[root.children[0]!]!.text).toBe("First");
  expect(undo.nodes[root.children[0]!]!.sourceId).toBeUndefined();
});

it("applies local edits against earlier master changes in the same batch", () => {
  const { doc, first } = linked();
  const next = apply(doc, [
    { op: "update_text", nodeId: "a", text: "Changed" },
    { op: "update_text", nodeId: first, text: "First" },
  ]);
  expect(next.nodes[first]).toMatchObject({ text: "First", overrides: ["text"] });
});

it("keeps the destination together with another writer's transition on undo", () => {
  const { doc, first } = linked();
  const mine = apply(doc, [{ op: "set_link", nodeId: first, linkToArtboardId: "hero", transition: "fade" }]);
  const theirs = apply(mine, [{ op: "set_link", nodeId: first, linkToArtboardId: "hero", transition: "slide" }]);
  const undo = replay(theirs, diffDocs(doc, mine, "Link")!, "back").doc!;
  expect(undo.nodes[first]).toMatchObject({ linkToArtboardId: "hero", transition: "slide" });
  expect(undo.nodes[first]!.overrides).toEqual(["linkToArtboardId", "transition"]);
});

it("drops unrecognized override keys and invalid transitions without applying metadata as content", () => {
  const { doc, first } = linked();
  const raw = JSON.parse(serializeFrame(doc, "side")!);
  const nodes = raw.nodes.map((node: { id: string }) => node.id !== first ? node : {
    ...node, linkToArtboardId: "hero", transition: "zoom",
    overrides: ["hidden", "hidden", "children", "component", "styles.bad", "attrs.onclick", "attrs.title", "styles.color", 4],
  });
  const record = parseFrame(JSON.stringify({ ...raw, nodes }))!;
  expect(record.nodes[first]!.overrides).toEqual(["attrs.title", "hidden", "styles.color"]);
  expect(record.nodes[first]!.transition).toBeUndefined();
  expect(record.nodes[first]!.attrs).toEqual({});
});

it("remaps sibling copies together regardless of the order in which an instance and master are duplicated", () => {
  const { doc, root } = linked();
  const { doc: copied, created } = applyLayerPatches(doc, [
    { op: "duplicate", nodeId: root, parentId: "side" },
    { op: "duplicate", nodeId: "row", parentId: "side" },
  ]);
  const copy = copied.nodes[created[0]!]!;
  const master = copied.nodes[created[1]!]!;
  expect(copy.instanceOf).toBe(master.id);
  expect(copied.nodes[copy.children[0]!]!.sourceId).toBe(master.children[0]);
  expect(copied.nodes[root]!.instanceOf).toBe("row");
});

describe("linked history across sequential and atomic operations", () => {
  it("undoes placement after undoing a move between artboards, despite newer move counters", () => {
    const start = apply(sampleDoc(), [
      { op: "create_component", nodeId: "row" },
      { op: "insert", parentId: "side", node: { tag: "div", id: "destination" } },
    ]);
    for (const parentId of ["hero", "destination"]) {
      const placed = applyLayerPatches(start, [{ op: "instantiate_component", nodeId: "row", parentId: "side" }]);
      const nodeId = placed.created[0]!;
      const moved = apply(placed.doc, [{ op: "move", nodeId, parentId }]);
      const back = replay(moved, diffDocs(placed.doc, moved, "Move")!, "back").doc!;
      expect(back.nodes[nodeId]!.parentId).toBe("side");
      const place = diffDocs(start, placed.doc, "Place")!;
      const undone = replay(back, place, "back").doc;
      expect(undone).not.toBeNull();
      expect(undone!.nodes[nodeId]).toBeUndefined();
      const redone = replay(undone!, place, "forward").doc!;
      expect(redone.nodes[nodeId]!.instanceOf).toBe("row");
      expect(replay(redone, place, "back").doc!.nodes[nodeId]).toBeUndefined();
    }
  });

  it("validates the restored relationship after undoing a detach plus a role or parent change", () => {
    const { doc, root, first } = linked();
    for (const follow of [
      { op: "create_component", nodeId: root },
      { op: "create_component", nodeId: first },
      { op: "move", nodeId: root, parentId: "row" },
    ] as const) {
      const edited = apply(doc, [{ op: "detach_instance", nodeId: root }, follow]);
      const entry = diffDocs(doc, edited, "Change relationship")!;
      const back = replay(edited, entry, "back").doc;
      expect(back).not.toBeNull();
      expect(back!.nodes[root]).toMatchObject({ instanceOf: "row", parentId: "side" });
      expect(back!.nodes[first]!.sourceId).toBe("a");
      const redone = replay(back!, entry, "forward").doc!;
      expect(redone.nodes[root]!.instanceOf).toBeUndefined();
      expect(treeProblems(redone)).toEqual([]);
      expect(replay(redone, entry, "back").doc!.nodes[root]!.instanceOf).toBe("row");
    }
  });
});
