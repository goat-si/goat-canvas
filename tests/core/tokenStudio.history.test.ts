import { Editor } from "../../src/state/editor.ts";
import { renameToken } from "../../src/core/tokenStudio.ts";
import { describe, expect, it } from "vitest";
import { diffDocs, EMPTY_HISTORY, record, step } from "../../src/core/history.ts";
import { apply, sampleDoc } from "../helpers.ts";

describe("token history", () => {
  it("undoes one token transaction and keeps a remote key change", () => {
    const start = { ...sampleDoc(), tokens: { "color-brand": "#0b6b45", "spacing-gap": "8px" } };
    const after = { ...start, tokens: { ...start.tokens, "color-brand": "#ffffff", "radius-card": "12px" } };
    const history = record(EMPTY_HISTORY, diffDocs(start, after, "Update token"));
    const remote = { ...after, tokens: { ...after.tokens, "color-brand": "#000000" } };
    const undone = step(remote, history, "back")!;
    expect(undone.result.doc?.tokens).toEqual({ "color-brand": "#000000", "spacing-gap": "8px" });
    expect(undone.history.future).toHaveLength(1);
  });
});

it("marks the master and instance frames dirty together and keeps override flags through undo and redo", () => {
  const editor = new Editor({ ...sampleDoc(), tokens: { "color-brand": "#117755", "color-action": "$color-brand" } });
  const { created } = editor.patch([
    { op: "update_style", nodeId: "a", styles: { color: "$color-brand" } },
    { op: "create_component", nodeId: "row" },
    { op: "instantiate_component", nodeId: "row", parentId: "side" },
  ], "Component");
  const [linked, custom] = editor.state.doc.nodes[created[0]!]!.children;
  editor.patch([{ op: "update_style", nodeId: custom!, styles: { color: "$color-brand" } }], "Override");
  const before = editor.state.doc;
  const mutation = renameToken(before.tokens!, before.nodes, "color-brand", { name: "ink", kind: "Color" });
  editor.editTokens(mutation.tokens, "Rename token", mutation.nodes, before.tokens);
  for (const frame of ["hero", "side"]) expect(editor.state.doc.frames[frame]!.rev).toBeGreaterThan(before.frames[frame]!.rev);
  const check = (ref: string) => {
    const { nodes, tokens } = editor.state.doc;
    expect(tokens?.["color-action"]).toBe(ref);
    expect(nodes[linked!]!.overrides).toBeUndefined();
    expect(nodes[custom!]!.overrides).toEqual(["styles.color"]);
    for (const id of ["a", linked!, custom!]) expect(nodes[id]!.styles.color).toBe(ref);
  };
  check("$color-ink");
  editor.undo();
  check("$color-brand");
  editor.redo();
  check("$color-ink");
});

it("refuses a partial rename replay when another writer has reclaimed the original name or added a binding", () => {
  const before = { ...sampleDoc(), tokens: { "color-brand": "#112233" } };
  const after = { ...before, tokens: { "color-ink": "#112233" } };
  const history = record(EMPTY_HISTORY, diffDocs(before, after, "Rename token"));
  const reclaimed = { ...after, tokens: { ...after.tokens, "color-brand": "#aa2233" } };
  const bound = apply(after, [{ op: "update_style", nodeId: "a", styles: { color: "$color-ink" } }]);
  for (const doc of [reclaimed, bound]) expect(step(doc, history, "back")!.result.doc).toBeNull();
});
