import { describe, expect, it } from "vitest";
import { diffDocs, EMPTY_HISTORY, type History, record, step } from "../../src/core/history.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp } from "../../src/core/types.ts";
import { apply, sampleDoc, treeProblems } from "../helpers.ts";

const edit = (doc: CanvasDoc, history: History, ops: LayerPatchOp[]) => {
  const next = apply(doc, ops);
  return { doc: next, history: record(history, diffDocs(doc, next, "Edit")) };
};
/** Without the counters of moves and edits, which go on rising when a step is taken back. */
const plain = ({ moves: _moves, edits: _edits, ...node }: LayerNode) => node;
const content = (doc: CanvasDoc) => ({ nodes: Object.fromEntries(Object.entries(doc.nodes).map(([id, node]) => [id, plain(node)])), pages: doc.pages, frames: Object.values(doc.frames).map((frame) => ({ ...frame, rev: 0 })) });

describe("undo and redo", () => {
  it("takes a whole batch back in one step, repeats it, and never reuses a rev", () => {
    const start = sampleDoc();
    const edited = edit(start, EMPTY_HISTORY, [{ op: "delete", nodeId: "row" }, { op: "update_text", nodeId: "title", text: "X" }]);
    const undone = step(edited.doc, edited.history, "back")!;
    expect(content(undone.result.doc!)).toEqual(content(start));
    expect(undone.result.doc!.frames.hero!.rev).toBeGreaterThan(edited.doc.frames.hero!.rev);
    const redone = step(undone.result.doc!, undone.history, "forward")!;
    expect(content(redone.result.doc!)).toEqual(content(edited.doc));
    expect(step(start, EMPTY_HISTORY, "back")).toBeNull();
  });

  it("keeps what someone else changed since", () => {
    const mine = edit(sampleDoc(), EMPTY_HISTORY, [{ op: "update_style", nodeId: "title", styles: { color: "#ff0000", "font-size": 50 } }]);
    const theirs = apply(mine.doc, [{ op: "update_text", nodeId: "title", text: "Agent text" }, { op: "update_style", nodeId: "title", styles: { color: "#00ff00" } }]);
    const { result } = step(theirs, mine.history, "back")!;
    expect(result.doc!.nodes.title).toMatchObject({ text: "Agent text", styles: { color: "#00ff00", "font-size": "40px" } });
  });

  it("puts a moved layer back into one parent although the other parent changed", () => {
    const mine = edit(sampleDoc(), EMPTY_HISTORY, [{ op: "move", nodeId: "title", parentId: "row" }]);
    const theirs = apply(mine.doc, [{ op: "insert", parentId: "row", node: { id: "agent", tag: "p", text: "x" } }]);
    const { result } = step(theirs, mine.history, "back")!;
    expect(result.doc!.nodes.hero!.children).toContain("title");
    expect(result.doc!.nodes.row!.children).toEqual(["a", "b", "agent"]);
    expect(treeProblems(result.doc!)).toEqual([]);
  });

  it("refuses to undo an insert that now holds someone else's layer, and a delete whose place is gone", () => {
    const inserted = edit(sampleDoc(), EMPTY_HISTORY, [{ op: "insert", parentId: "hero", node: { id: "box", tag: "div" } }]);
    const filled = apply(inserted.doc, [{ op: "insert", parentId: "box", node: { tag: "p", text: "agent" } }]);
    expect(step(filled, inserted.history, "back")!.result.doc).toBeNull();
    const deleted = edit(sampleDoc(), EMPTY_HISTORY, [{ op: "delete", nodeId: "a" }]);
    const gone = apply(deleted.doc, [{ op: "delete", nodeId: "row" }]);
    const refused = step(gone, deleted.history, "back")!;
    expect(refused.result.doc).toBeNull();
    expect(refused.history.past).toEqual([]);
  });

  it("keeps a sound tree through random edits by two writers with undo and redo in between", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    let doc = sampleDoc();
    let history: History = EMPTY_HISTORY;
    let steps = 0;
    for (let i = 0; i < 3000; i += 1) {
      const ids = Object.keys(doc.nodes);
      const pick = () => ids[random(ids.length)] ?? "page-1";
      const makers: (() => LayerPatchOp)[] = [
        () => ({ op: "insert", parentId: pick(), index: random(4), node: { tag: "div", children: [{ tag: "p", text: "t" }] } }),
        () => ({ op: "insert", parentId: "page-1", node: { tag: "div" } }),
        () => ({ op: "move", nodeId: pick(), parentId: pick(), index: random(4) }),
        () => ({ op: "duplicate", nodeId: pick() }),
        () => ({ op: "update_style", nodeId: pick(), styles: { color: `#${String(random(900) + 100)}`, width: random(500) + 10 } }),
        () => ({ op: "delete", nodeId: pick() }),
      ];
      const choice = random(10);
      if (choice < 6) {
        try {
          const { doc: next } = applyLayerPatches(doc, [makers[random(ids.length > 150 ? 6 : makers.length)]!()]);
          if (random(2) === 0) history = record(history, diffDocs(doc, next, "Edit"));
          doc = next;
        } catch {
          continue;
        }
      } else {
        const moved = step(doc, history, choice < 9 ? "back" : "forward");
        if (!moved) continue;
        history = moved.history;
        if (moved.result.doc) {
          doc = moved.result.doc;
          steps += 1;
        }
      }
      expect(treeProblems(doc)).toEqual([]);
    }
    expect(steps).toBeGreaterThan(200);
  });
});
