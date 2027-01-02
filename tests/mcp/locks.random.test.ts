import { expect, it } from "vitest";
import { openFileHost } from "../../mcp-server/fileHost.ts";
import { exportInlineHtml } from "../../src/core/codegen.ts";
import { rootIdOf, subtreeIds } from "../../src/core/tree.ts";
import type { CanvasDoc, LayerTreeInput, LoosePatchOp } from "../../src/core/types.ts";
import { createEngine, type ToolError } from "../../src/mcp/engine.ts";

/** What a locked layer is to a person: its drawing with the names and links in it, and its place. */
const held = (doc: CanvasDoc, id: string) => {
  if (!doc.nodes[id] || !rootIdOf(doc, id)) return "gone";
  const { rev: _rev, ...frame } = doc.frames[id] ?? { rev: 0 };
  const inside = subtreeIds(doc.nodes, id).map((item) => { const { name, linkToArtboardId, hidden, locked, component, instanceOf, sourceId, overrides } = doc.nodes[item]!; return [item, name, linkToArtboardId, hidden, locked, component, instanceOf, sourceId, overrides]; });
  return JSON.stringify([doc.nodes[id]!.parentId, frame, inside, exportInlineHtml(doc, id)]);
};

it.each(Array.from({ length: 60 }, (_, seed) => seed))("a lock lets through what leaves the layer alone, and nothing else (seed %i)", async (seed) => {
  let state = seed * 15485863 + 3;
  const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
  const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;
  const host = await openFileHost(null, false);
  const engine = createEngine(host);
  const tree = (depth: number): LayerTreeInput => (depth > 1 || random(3) === 0 ? { tag: "p", text: `Text ${random(9)}`, styles: { color: "$color-a" } } : { tag: "div", name: `Box ${random(4)}`, children: Array.from({ length: 1 + random(3) }, () => tree(depth + 1)) });
  const call = (ops: LoosePatchOp[], more = {}) => engine.call("patch_layers", { ops, ...more });
  await engine.call("patch_tokens", { ops: [{ op: "upsert", name: "color-a", value: "#111111" }, { op: "upsert", name: "color-b", value: "#222222" }] });
  await call([1, 2, 3].map((i) => ({ op: "insert", parentId: "page-1", node: { tag: "div", name: `Board ${i}`, children: [tree(0), tree(0), tree(0)] } })));
  const ids = () => Object.keys(host.getDoc().nodes);
  const boxes = () => ids().filter((id) => host.getDoc().nodes[id]!.tag === "div");
  for (let i = 0; i < 3; i += 1) await call([{ op: "create_component", nodeId: pick(boxes()), as: "m" }, { op: "instantiate_component", nodeId: "@m", parentId: pick(boxes()) }]).catch(() => {});
  await call(Array.from({ length: 3 }, () => ({ op: "toggle", nodeId: pick(ids()), locked: true })));

  let [passed, refused] = [0, 0];
  for (let round = 0; round < 40; round += 1) {
    const nodeId = pick(ids());
    const before = host.getDoc();
    const op = pick<() => LoosePatchOp>([
      () => ({ op: "update", nodeId, styles: { gap: random(9) } }), () => ({ op: "rename", nodeId, name: `Name ${random(4)}` }), () => ({ op: "update_text", nodeId, text: `Text ${random(9)}` }),
      () => ({ op: "delete", nodeId }), () => ({ op: "duplicate", nodeId, locked: false }), () => ({ op: "move", nodeId, parentId: pick(boxes()), index: random(3) }), () => ({ op: "move", nodeId, parentId: before.nodes[nodeId]!.parentId ?? "page-1", index: random(3) }),
      () => ({ op: "insert", parentId: nodeId, index: random(3), node: tree(1) }), () => ({ op: "set_link", nodeId, linkToArtboardId: pick(Object.keys(before.frames)) }), () => ({ op: "detach_instance", nodeId }), () => ({ op: "create_component", nodeId }),
      () => ({ op: "instantiate_component", nodeId, parentId: pick(boxes()) }), () => ({ op: "reset_overrides", nodeId }), () => ({ op: "replace", nodeId, node: { html: `<div><use-layer id="${pick(ids())}"/></div>` } }), () => ({ op: "toggle", nodeId, hidden: random(2) === 0 }),
    ])();
    const locked = ids().filter((id) => before.nodes[id]!.locked);
    const error = await call([op]).then(() => null, (reason: ToolError) => reason);
    if (error && error.code !== "layer_locked") continue;
    if (!error) {
      passed += 1;
      for (const id of locked) expect(held(host.getDoc(), id), `${id} after ${JSON.stringify(op)}`).toBe(held(before, id));
      continue;
    }
    refused += 1;
    expect(host.getDoc()).toBe(before);
    await call([op], { overrideLocked: true });
    const after = host.getDoc();
    const around = (doc: CanvasDoc, id: string) => JSON.stringify(doc.nodes[id]?.parentId ? doc.nodes[doc.nodes[id]!.parentId!]?.children : doc.pages);
    expect(locked.some((id) => held(after, id) !== held(before, id) || (op.op === "move" && op.nodeId === id && around(after, id) !== around(before, id))), `refused ${JSON.stringify(op)}`).toBe(true);
    if (ids().length < 6) break;
  }
  expect(passed + refused).toBeGreaterThan(5);
});
