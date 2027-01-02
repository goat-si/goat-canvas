import { projectedRevision } from "./frameRevision.ts";
import { isId } from "./ids.ts";
import { mergeRecord, sanitizeStyles } from "./css.ts";
import { isContainerTag, sanitizeAttrs } from "./sanitizer.ts";
import { ancestorsOf, isInside, rootIdOf, sameNode, subtreeIds } from "./tree.ts";
import type { ArtboardFrame, CanvasDoc, LayerNode, Transition } from "./types.ts";
import { applyOverrides, changedFields, isOverride, withOverrides } from "./versions.ts";

export function instanceRoot(doc: CanvasDoc, nodeId: string): LayerNode | undefined {
  const node = doc.nodes[nodeId];
  return node?.instanceOf ? node : ancestorsOf(doc, nodeId).find((item) => item.instanceOf);
}

export function insideMaster(doc: CanvasDoc, nodeId: string): boolean {
  return !!doc.nodes[nodeId]?.component || ancestorsOf(doc, nodeId).some((item) => item.component);
}

export function containsComponent(doc: CanvasDoc, nodeId: string): boolean {
  return subtreeIds(doc.nodes, nodeId).some((id) => doc.nodes[id]!.component || doc.nodes[id]!.instanceOf);
}

export const isTransition = (value: unknown): value is Transition => value === "instant" || value === "fade" || value === "slide";

function allowedOverride(tag: string, field: string): boolean {
  // A removal can be an override even though there is no value in the saved map.
  if (field.startsWith("styles.")) {
    const key = field.slice(7);
    return Object.hasOwn(sanitizeStyles({ [key]: null }, [], tag), key);
  }
  if (field.startsWith("attrs.")) {
    const key = field.slice(6);
    return Object.hasOwn(sanitizeAttrs(tag, { [key]: null }, [], tag), key);
  }
  return true;
}

export function parseLinks(raw: Record<string, unknown>): Partial<LayerNode> {
  const link = isId(raw.linkToArtboardId) ? {
    linkToArtboardId: raw.linkToArtboardId,
    ...(isTransition(raw.transition) ? { transition: raw.transition } : {}),
  } : {};
  const tag = typeof raw.tag === "string" ? raw.tag : "";
  const container = isContainerTag(tag);
  const instance = isId(raw.instanceOf) && raw.instanceOf !== raw.id && container ? raw.instanceOf : null;
  const source = isId(raw.sourceId) && raw.sourceId !== raw.id ? raw.sourceId : null;
  if (raw.component === true) return container && !instance && !source ? { ...link, component: true } : link;
  if (!!instance === !!source) return link;
  const overrides = Array.isArray(raw.overrides)
    ? [...new Set(raw.overrides.filter(isOverride))].filter((field) => allowedOverride(tag, field)).sort() : [];
  return {
    ...link, ...(instance ? { instanceOf: instance } : { sourceId: source! }),
    ...(overrides.length ? { overrides } : {}),
  };
}

/** Takes the role from a component or an instance that two windows have put into another one between them, as nobody could alone. */
export function dropNested(nodes: Record<string, LayerNode>, frameId: string, guests = false): void {
  const linked = new Map<string, "master" | "instance">();
  for (const id of subtreeIds(nodes, frameId)) {
    const node = nodes[id]!;
    const nested = (node.parentId && linked.get(node.parentId)) || (guests && node.sourceId && node.parentId === frameId ? "instance" : undefined);
    if ((nested && (node.component || node.instanceOf)) || (node.sourceId && nested !== "instance")) {
      const { component, instanceOf, sourceId, overrides, ...rest } = node;
      nodes[id] = rest;
    }
    if (nested) linked.set(id, nested);
    else if (node.component) linked.set(id, "master");
    else if (node.instanceOf) linked.set(id, "instance");
  }
}

/**
 * Validate roles against the repaired parent tree. A missing external master can still arrive in another record. With `guests`, a layer
 * of an instance that has gone to another artboard ahead of it stays one. It hangs from the artboard, where no such layer can be else.
 */
export function checkedRoles(doc: CanvasDoc, frameId: string, guests = false): CanvasDoc["nodes"] {
  if (!Object.values(doc.nodes).some((node) => node.instanceOf || node.sourceId || node.component)) return doc.nodes;
  const nodes = { ...doc.nodes };
  dropNested(nodes, frameId, guests);
  for (const node of Object.values(nodes)) {
    if (!node.instanceOf) continue;
    const master = nodes[node.instanceOf];
    if ((master && (!master.component || master.tag !== node.tag)) || !bySource(nodes, node)) detachInstance(nodes, node.id);
  }
  return nodes;
}

/** Whether the component decides if a layer of a stored record is there: it belongs to an instance that still is one in `doc`, or that is gone. */
export function followsMaster(doc: CanvasDoc, stored: CanvasDoc["nodes"], id: string): boolean {
  let at: LayerNode | undefined = stored[id];
  while (at?.sourceId) at = at.parentId ? stored[at.parentId] : undefined;
  return Boolean(stored[id]?.sourceId && at?.instanceOf && (!doc.nodes[at.id] || doc.nodes[at.id]!.instanceOf));
}

/** Layers of an instance without the instance around them become plain layers. */
export function dropOrphans(nodes: Record<string, LayerNode>): void {
  for (const id of Object.keys(nodes)) {
    if (!nodes[id]!.sourceId) continue;
    let above: LayerNode | undefined = nodes[id];
    while (above && !above.instanceOf) above = above.parentId ? nodes[above.parentId] : undefined;
    if (above) continue;
    const { sourceId, overrides, ...rest } = nodes[id]!;
    nodes[id] = rest;
  }
}

export function remapLinks(node: LayerNode, ids: ReadonlyMap<string, string>): LayerNode {
  return {
    ...node,
    ...(node.instanceOf ? { instanceOf: ids.get(node.instanceOf) ?? node.instanceOf } : {}),
    ...(node.sourceId ? { sourceId: ids.get(node.sourceId) ?? node.sourceId } : {}),
    ...(node.linkToArtboardId ? { linkToArtboardId: ids.get(node.linkToArtboardId) ?? node.linkToArtboardId } : {}),
  };
}

export function detachInstance(nodes: Record<string, LayerNode>, id: string): void {
  for (const layer of subtreeIds(nodes, id)) {
    const { instanceOf, sourceId, overrides, ...rest } = nodes[layer]!;
    nodes[layer] = rest;
  }
}

/** Only direct edits create overrides. Propagation and undo call reconciliation separately. */
export function localEdit(before: LayerNode, after: LayerNode, frame?: ArtboardFrame, next?: ArtboardFrame): LayerNode {
  const fields = changedFields(before, after).filter(isOverride);
  if (frame && next) {
    if (frame.width !== next.width) fields.push("styles.width");
    if (frame.height !== next.height) fields.push("styles.height");
  }
  if (fields.includes("linkToArtboardId") || fields.includes("transition")) fields.push("linkToArtboardId", "transition");
  return fields.length ? withOverrides(after, [...(before.overrides ?? []), ...fields]) : after;
}

/** A missing child gets the same ID on every reader even if only the master write made it to storage. */
function childId(root: string, source: string, used: Set<string>): string {
  const stem = `${root.slice(0, 27)}-${source.slice(0, 27)}`;
  let id = stem;
  for (let i = 2; used.has(id); i++) id = `${stem}-${i}`;
  used.add(id);
  return id;
}

function materialize(source: LayerNode, local: LayerNode | undefined, id: string, parentId: string | null, children: string[]): LayerNode {
  const { component, moves, edits, ...content } = source;
  // The root is placed in its own parent. Its children still follow the master's layout.
  if (component && local && parentId) {
    const placement = ["position", "top", "left", "right", "bottom", "translate", "transform"];
    content.styles = mergeRecord(source.styles, Object.fromEntries(placement.map((key) => [key, local.styles[key] ?? null])));
  }
  const node: LayerNode = {
    ...content, id, parentId, children,
    ...(component ? { instanceOf: source.id } : { sourceId: source.id }),
    ...(local?.moves ? { moves: local.moves } : {}),
    ...(local?.edits ? { edits: local.edits } : {}),
    ...(local?.overrides ? { overrides: local.overrides } : {}),
  };
  const next = local?.overrides ? applyOverrides(node, local) : node;
  return local && sameNode(local, next) ? local : next;
}

/** A normal instance has one materialized descendant per source. A partial stored frame may have older children. */
function bySource(nodes: CanvasDoc["nodes"], root: LayerNode): Map<string, LayerNode> | null {
  const found = new Map([[root.instanceOf!, root]]);
  for (const id of subtreeIds(nodes, root.id).slice(1)) {
    const child = nodes[id]!;
    if (!child.sourceId || found.has(child.sourceId) || child.component || child.instanceOf) return null;
    found.set(child.sourceId, child);
  }
  return found;
}

/** The instances that do not have the layers of their master, because the two were stored at different times. */
export function unlikeMaster(doc: CanvasDoc): string[] {
  return Object.values(doc.nodes).filter((node) => {
    if (!node.instanceOf || !doc.nodes[node.instanceOf]?.component) return false;
    const copies = bySource(doc.nodes, node);
    const sources = subtreeIds(doc.nodes, node.instanceOf);
    return !copies || copies.size !== sources.length || sources.some((id) => !copies.has(id));
  }).map(({ id }) => id);
}

interface Change {
  readonly before: CanvasDoc;
  readonly reject?: (reason: string) => never;
}

/** Resolve from the master only after all available frames have been joined. Never edit a stored record on read.
 * On a local patch, rejecting a structural conflict aborts the batch. Readers keep the last materialized copy. */
export function reconcileComponents(doc: CanvasDoc, change?: Change): CanvasDoc {
  const before = change?.before;
  const roots = Object.values(doc.nodes).filter((node) => node.instanceOf);
  if (!roots.length) return doc;
  const nodes = { ...doc.nodes };
  const frames = { ...doc.frames };
  const used = new Set([...Object.keys(nodes), ...doc.pages.map((page) => page.id)]);
  const counts = new Map<string, number>();
  const sources = new Map<string, string[]>();
  const projected = new Map<string, Set<string>>();
  for (const root of roots) {
    const master = nodes[root.instanceOf!];
    if (!master?.component || master.tag !== root.tag || instanceRoot(doc, master.id) || insideMaster(doc, root.id)) continue;
    let ids = sources.get(master.id);
    if (!ids) {
      ids = subtreeIds(nodes, master.id);
      if (ids.slice(1).some((id) => nodes[id]!.instanceOf || nodes[id]!.component || nodes[id]!.sourceId)) ids = [];
      sources.set(master.id, ids);
    }
    if (!ids.length) continue;
    const local = bySource(nodes, root);
    const home = rootIdOf(doc, root.id);
    if (!local || !home) continue;
    // Frame keys arrive independently. A missing source might simply be in the
    // next record. Only an edit of a previously present source can remove its copy.
    const sourceIds = new Set(ids);
    const removed = [...local.keys()].filter((id) => !sourceIds.has(id));
    // Replacing a node can also reuse its ID with a different tag. Treat
    // incompatible pairs like missing sources, never as permission to overwrite.
    const replaced = [...local].filter(([id, node]) => sourceIds.has(id) && node.tag !== nodes[id]!.tag);
    const previouslyMatched = (id: string) => before && before.nodes[id]?.tag === local.get(id)?.tag && isInside(before, id, master.id);
    if (removed.some((id) => !previouslyMatched(id)) || replaced.some(([id]) => !previouslyMatched(id))) continue;
    const size = counts.get(home) ?? subtreeIds(nodes, home).length;
    const total = size + ids.length - local.size;
    if (total > MAX_LAYERS && total > size) {
      if (!before?.nodes[root.id] || ids.length > subtreeIds(before.nodes, master.id).length) {
        change?.reject?.(`"${nodes[home]!.name}" would hold more than ${MAX_LAYERS} layers`);
      }
      continue;
    }
    const conflicts = ids.filter((id) => nodes[id]!.children.length && local.get(id)?.overrides?.includes("text"));
    if (conflicts.length) {
      // Preserve a collision assembled from concurrent records without making
      // every subsequent edit, including an unrelated artboard, fail.
      if (conflicts.some((id) => !before?.nodes[id]?.children.length ||
        !before.nodes[local.get(id)!.id]?.overrides?.includes("text"))) {
        change?.reject?.("A local text override cannot hold layers. Detach the instance first");
      }
      continue;
    }
    counts.set(home, total);
    const copies = new Map(ids.map((id) => [id, local.get(id)?.id ?? childId(root.id, id, used)]));
    for (const id of removed) delete nodes[local.get(id)!.id];
    const frame = frames[master.id];
    if (frame && frames[root.id]) {
      const target = frames[root.id]!;
      const width = root.overrides?.includes("styles.width") ? target.width : frame.width;
      const height = root.overrides?.includes("styles.height") ? target.height : frame.height;
      if (target.width !== width || target.height !== height) frames[root.id] = { ...target, width, height };
    }
    let changed = frames[home] !== doc.frames[home];
    for (const sourceId of ids) {
      const source = nodes[sourceId]!;
      const content = source === master && frame && root.parentId
        ? { ...source, styles: { ...source.styles, width: `${frame.width}px`, height: `${frame.height}px` } } : source;
      const id = copies.get(sourceId)!;
      const parent = source === master ? root.parentId : copies.get(source.parentId!)!;
      // A replacement may reuse an ID with another tag. Its old attributes were checked for a different tag.
      const previous = local.get(sourceId);
      nodes[id] = materialize(content, previous?.tag === source.tag ? previous : undefined, id, parent, source.children.map((child) => copies.get(child)!));
      if (nodes[id] !== previous) changed = true;
    }
    if (!change && changed) {
      const source = rootIdOf(doc, master.id)!;
      if (!projected.has(home)) projected.set(home, new Set());
      projected.get(home)!.add(source);
    }
  }
  // A fresh reader has no prior in-memory revision to compare against. When
  // only a master has reached storage, its revision contributes to the public
  // precondition for the new picture. Leave the storage slot's CAS token alone.
  for (const [home, dependencies] of projected) {
    frames[home] = { ...frames[home]!, rev: projectedRevision(doc, home, dependencies) };
  }
  return { ...doc, nodes, frames };
}

/** Layers in one artboard, including materialized copies. */
export const MAX_LAYERS = 5000;
