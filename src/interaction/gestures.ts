import { isLocked, topMost } from "../core/tree.ts";
import type { ArtboardFrame, LayerPatchOp, StyleInput } from "../core/types.ts";
import { type Point, type Rect, toCanvas, unionRects } from "../renderer/camera.ts";
import type { CanvasView } from "./canvasView.ts";
import { canHold, type DropTarget, findDrop, flowAxis, moveOps } from "./drop.ts";
import { containsPoint, type Handle, intersects, type Side } from "./overlay.ts";
import { collectSnapTargets, computeMoveSnap, computeResizeSnap, screenRectToCanvas } from "./snapGuides.ts";

export interface PointerState {
  /** Browser window coordinates. */
  readonly client: Point;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly meta?: boolean;
  readonly ctrl?: boolean;
}

/** A pointer action from press to release. `move` runs inside an animation frame and only writes to the DOM. */
export interface Gesture {
  readonly cursor?: string;
  move(pointer: PointerState): void;
  end(commit: boolean, moved: boolean, pointer: PointerState): void;
}

export interface ResizeRectOptions {
  readonly shift?: boolean;
  readonly alt?: boolean;
  readonly minWidth?: number;
  readonly minHeight?: number;
}

export interface GroupMemberSnapshot {
  readonly id: string;
  readonly kind: "frame" | "free" | "flow";
  /** Initial canvas-space bounding rect. */
  readonly rect: Rect;
  /** Initial CSS left/top in local positioning context (used for `frame` and `free`). */
  readonly originLeft: number;
  readonly originTop: number;
  /** Flex main axis of parent container when `kind === "flow"`. */
  readonly parentAxis: "x" | "y" | null;
}

const round = Math.round;
const between = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });
const snapBypassedForMove = (pointer: PointerState): boolean => Boolean(pointer.alt || pointer.meta || pointer.ctrl);
const snapBypassedForResize = (pointer: PointerState): boolean => Boolean(pointer.meta || pointer.ctrl);

/**
 * Computes a resized bounding rectangle for any of the 8 handles, supporting:
 * - `shift`: aspect-ratio lock on corner handles
 * - `alt`: symmetric resize from the original center
 */
export function computeResizeRect(origin: Rect, handle: Handle, dx: number, dy: number, options: ResizeRectOptions = {}): Rect {
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");
  const minW = options.minWidth ?? 1;
  const minH = options.minHeight ?? 1;
  const factor = options.alt ? 2 : 1;

  let width = east || west ? Math.max(minW, origin.width + factor * (east ? dx : -dx)) : origin.width;
  let height = north || south ? Math.max(minH, origin.height + factor * (south ? dy : -dy)) : origin.height;
  const corner = (east || west) && (north || south);
  if (options.shift && corner && origin.width > 0 && origin.height > 0) {
    const scale = Math.max(width / origin.width, height / origin.height, minW / origin.width, minH / origin.height);
    width = origin.width * scale;
    height = origin.height * scale;
  }

  let x = origin.x;
  let y = origin.y;
  if (options.alt) {
    if (east || west) x = origin.x + (origin.width - width) / 2;
    if (north || south) y = origin.y + (origin.height - height) / 2;
  } else {
    if (west) x = origin.x + origin.width - width;
    if (north) y = origin.y + origin.height - height;
  }
  return { x, y, width, height };
}

/**
 * Projects each member of a multi-select group from `fromGroup` to `toGroup` and returns
 * the exact style patch per member (`left`/`top`/`width`/`height` + flex override for flow items).
 */
export function computeGroupMemberStyles(
  members: readonly GroupMemberSnapshot[],
  fromGroup: Rect,
  toGroup: Rect,
  handle: Handle,
): { readonly id: string; readonly kind: GroupMemberSnapshot["kind"]; readonly styles: StyleInput; readonly frameRect?: Rect }[] {
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");
  const sx = toGroup.width / Math.max(1, fromGroup.width);
  const sy = toGroup.height / Math.max(1, fromGroup.height);

  return members.map((member) => {
    const minSize = member.kind === "frame" ? 8 : 1;
    const nextW = east || west ? Math.max(minSize, member.rect.width * sx) : member.rect.width;
    const nextH = north || south ? Math.max(minSize, member.rect.height * sy) : member.rect.height;
    const nextCanvasX = east || west ? toGroup.x + (member.rect.x - fromGroup.x) * sx : member.rect.x;
    const nextCanvasY = north || south ? toGroup.y + (member.rect.y - fromGroup.y) * sy : member.rect.y;
    const styles: Record<string, string | number | null> = {};

    if (member.kind === "frame") {
      const fx = round(nextCanvasX);
      const fy = round(nextCanvasY);
      const fw = round(nextW);
      const fh = round(nextH);
      styles.left = `${fx}px`;
      styles.top = `${fy}px`;
      styles.width = `${fw}px`;
      styles.height = `${fh}px`;
      return { id: member.id, kind: member.kind, styles, frameRect: { x: fx, y: fy, width: fw, height: fh } };
    }

    if (east || west) styles.width = `${round(nextW)}px`;
    if (north || south) styles.height = `${round(nextH)}px`;
    if (member.kind === "free") {
      const ddx = nextCanvasX - member.rect.x;
      const ddy = nextCanvasY - member.rect.y;
      styles.left = `${round(member.originLeft + ddx)}px`;
      styles.top = `${round(member.originTop + ddy)}px`;
      styles.right = null;
      styles.bottom = null;
    } else if ((member.parentAxis === "x" && styles.width) || (member.parentAxis === "y" && styles.height)) {
      Object.assign(styles, { flex: "0 0 auto", "flex-grow": null, "flex-shrink": null, "flex-basis": null });
    }
    return { id: member.id, kind: member.kind, styles };
  });
}

export function panGesture(view: CanvasView, start: PointerState): Gesture {
  let last = start.client;
  return {
    cursor: "grabbing",
    move({ client }) {
      view.camera.pan(client.x - last.x, client.y - last.y);
      last = client;
    },
    end() {},
  };
}

export function moveFramesGesture(view: CanvasView, ids: readonly string[], start: PointerState): Gesture {
  const { doc, pageId } = view.editor.state;
  const frames = ids.map((id) => doc.frames[id]).filter((frame): frame is ArtboardFrame => Boolean(frame));
  const originBounds = unionRects(frames.map((frame) => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height })));
  const snapTargets = collectSnapTargets(doc, pageId, frames.map((frame) => frame.id), () => null);

  const solveDelta = (pointer: PointerState) => {
    const zoom = view.camera.camera.z;
    let dx = (pointer.client.x - start.client.x) / zoom;
    let dy = (pointer.client.y - start.client.y) / zoom;
    let lockAxis: "x" | "y" | undefined;
    if (pointer.shift) {
      if (Math.abs(dx) >= Math.abs(dy)) {
        dy = 0;
        lockAxis = "x";
      } else {
        dx = 0;
        lockAxis = "y";
      }
    }
    if (!originBounds) return { dx, dy, guides: [] as const };
    const candidate: Rect = { ...originBounds, x: originBounds.x + dx, y: originBounds.y + dy };
    const snap = computeMoveSnap(candidate, snapTargets, { zoom, bypass: snapBypassedForMove(pointer), ...(lockAxis ? { lockAxis } : {}) });
    return { dx: dx + snap.dx, dy: dy + snap.dy, guides: snap.guides };
  };

  return {
    move(pointer) {
      const { dx, dy, guides } = solveDelta(pointer);
      for (const frame of frames) {
        view.stage.previewFrame(frame.id, { ...frame, x: round(frame.x + dx), y: round(frame.y + dy) });
      }
      view.overlay.setSnapGuides(guides);
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      for (const frame of frames) view.stage.restoreFrame(frame.id);
      view.overlay.setSnapGuides([]);
      if (!commit || !moved) return;
      const { dx, dy } = solveDelta(pointer);
      view.editor.edit(frames.map((frame) => ({
        op: "update_style",
        nodeId: frame.id,
        styles: { left: round(frame.x + dx), top: round(frame.y + dy) },
      })), "Move artboard");
    },
  };
}

/** Free layers follow the pointer with smart snap guides. Layers in the flow are carried to a new place in the tree. */
export function moveLayersGesture(view: CanvasView, selection: readonly string[], start: PointerState): Gesture {
  const { doc, pageId } = view.editor.state;
  const ids = topMost(doc, selection).filter((id) => !doc.frames[id] && !isLocked(doc, id));
  const cam = view.camera.camera;
  const rectOfCanvas = (id: string): Rect | null => {
    const r = view.overlay.rectOf(id);
    return r ? screenRectToCanvas(r, cam) : null;
  };
  const parts = ids.map((id) => {
    const element = view.stage.styledElementOf(id)!;
    const style = getComputedStyle(element);
    return {
      id,
      element,
      free: style.position === "absolute",
      left: Number.parseFloat(style.left) || 0,
      top: Number.parseFloat(style.top) || 0,
      canvasRect: rectOfCanvas(id),
    };
  });
  const free = parts.filter((part) => part.free);
  const flow = parts.filter((part) => !part.free).map((part) => part.id);
  const freeBounds = unionRects(free.map((part) => part.canvasRect).filter((rect): rect is Rect => rect !== null));
  const snapTargets = free.length > 0 ? collectSnapTargets(doc, pageId, free.map((part) => part.id), rectOfCanvas) : [];

  let drop: DropTarget | null = null;
  const solveDelta = (pointer: PointerState) => {
    const zoom = view.camera.camera.z;
    let x = (pointer.client.x - start.client.x) / zoom;
    let y = (pointer.client.y - start.client.y) / zoom;
    let lockAxis: "x" | "y" | undefined;
    if (pointer.shift) {
      if (Math.abs(x) >= Math.abs(y)) {
        y = 0;
        lockAxis = "x";
      } else {
        x = 0;
        lockAxis = "y";
      }
    }
    if (freeBounds && free.length > 0) {
      const candidate: Rect = { ...freeBounds, x: freeBounds.x + x, y: freeBounds.y + y };
      const snap = computeMoveSnap(candidate, snapTargets, { zoom, bypass: snapBypassedForMove(pointer), ...(lockAxis ? { lockAxis } : {}) });
      return { x: x + snap.dx, y: y + snap.dy, guides: snap.guides };
    }
    return { x, y, guides: [] as const };
  };
  const clear = () => {
    for (const { id } of parts) view.stage.rendererFor(id)?.restore(id);
    view.overlay.setDrop(null, null);
    view.overlay.setSnapGuides([]);
  };
  return {
    cursor: "grabbing",
    move(pointer) {
      const { x, y, guides } = solveDelta(pointer);
      for (const { element, free: isFree } of parts) {
        element.style.translate = `${isFree ? round(x) : x}px ${isFree ? round(y) : y}px`;
        if (!isFree) element.style.opacity = "0.55";
      }
      view.overlay.setSnapGuides(guides);
      if (flow.length > 0) {
        drop = findDrop(doc, view.stage, view.overlay, pointer.client, flow);
        view.overlay.setDrop(drop?.line ?? null, drop?.parentRect ?? null);
      }
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      clear();
      if (!commit || !moved) return;
      const { x, y } = solveDelta(pointer);
      const ops: LayerPatchOp[] = free.map(({ id, left, top }) => ({
        op: "update_style",
        nodeId: id,
        styles: { left: round(left + x), top: round(top + y), right: null, bottom: null },
      }));
      if (drop && doc.nodes[drop.parentId]) ops.push(...moveOps(doc, flow, drop.parentId, drop.beforeId));
      view.editor.edit(ops, "Move layer");
    },
  };
}

export function resizeGesture(view: CanvasView, id: string, handle: Handle, start: PointerState): Gesture {
  const { doc, pageId } = view.editor.state;
  const frame = doc.frames[id];
  const element = view.stage.elementOf(id)!;
  const bounds = element.getBoundingClientRect();
  const cam = view.camera.camera;
  const zoom = cam.z;
  const from = { width: bounds.width / zoom, height: bounds.height / zoom };
  const style = getComputedStyle(element);
  const free = !frame && style.position === "absolute";
  const origin = { left: frame?.x ?? (Number.parseFloat(style.left) || 0), top: frame?.y ?? (Number.parseFloat(style.top) || 0) };
  const screenRect = view.overlay.rectOf(id);
  const canvasOrigin: Rect = frame
    ? { x: frame.x, y: frame.y, width: frame.width, height: frame.height }
    : screenRect
      ? screenRectToCanvas(screenRect, cam)
      : { x: origin.left, y: origin.top, width: from.width, height: from.height };
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");
  const node = doc.nodes[id]!;
  const parent = node.parentId ? view.stage.styledElementOf(node.parentId) : null;
  const parentAxis = parent && getComputedStyle(parent).display.includes("flex") ? flowAxis(parent) : null;
  const least = frame ? 8 : 1;

  const rectOfCanvas = (targetId: string): Rect | null => {
    const r = view.overlay.rectOf(targetId);
    return r ? screenRectToCanvas(r, cam) : null;
  };
  // At zoomed-out overview scales (<0.5), snap to parent/artboard edges only so fine handle drags remain exact.
  const snapTargets = collectSnapTargets(doc, pageId, [id], rectOfCanvas, { includeSiblings: zoom >= 0.5 });

  const solve = (pointer: PointerState) => {
    const dx = (pointer.client.x - start.client.x) / zoom;
    const dy = (pointer.client.y - start.client.y) / zoom;
    const raw = computeResizeRect(canvasOrigin, handle, dx, dy, { shift: pointer.shift, alt: pointer.alt, minWidth: least, minHeight: least });
    const corner = (east || west) && (north || south);
    // Avoid distorting a Shift aspect-locked corner with single-axis snapping.
    const bypass = snapBypassedForResize(pointer) || (pointer.shift && corner);
    const snapped = computeResizeSnap(raw, handle, snapTargets, {
      zoom,
      bypass,
      minWidth: least,
      minHeight: least,
      fromCenter: pointer.alt,
      origin: canvasOrigin,
    });
    const finalRect = snapped.rect;
    const next: Record<string, string | number | null> = {};
    if (east || west) next.width = `${round(finalRect.width)}px`;
    if (north || south) next.height = `${round(finalRect.height)}px`;
    if (frame || free) {
      const ddx = finalRect.x - canvasOrigin.x;
      const ddy = finalRect.y - canvasOrigin.y;
      if (west || (pointer.alt && (east || west))) next.left = `${round(origin.left + ddx)}px`;
      if (north || (pointer.alt && (north || south))) next.top = `${round(origin.top + ddy)}px`;
      if (free && (west || (pointer.alt && (east || west)))) next.right = null;
      if (free && (north || (pointer.alt && (north || south)))) next.bottom = null;
    } else if ((parentAxis === "x" && next.width) || (parentAxis === "y" && next.height)) {
      // A growing item ignores its size, so a size set by hand switches growing and shrinking off.
      Object.assign(next, { flex: "0 0 auto", "flex-grow": null, "flex-shrink": null, "flex-basis": null });
    }
    return { styles: next as StyleInput, guides: snapped.guides };
  };

  return {
    cursor: `${handle}-resize`,
    move(pointer) {
      const { styles: next, guides } = solve(pointer);
      if (frame) {
        const px = (value: unknown, fallback: number) => (value === undefined ? fallback : Number.parseFloat(String(value)));
        view.stage.previewFrame(id, { x: px(next.left, frame.x), y: px(next.top, frame.y), width: px(next.width, frame.width), height: px(next.height, frame.height) });
      } else view.stage.rendererFor(id)?.preview(id, next as Record<string, string | null>);
      view.overlay.setSnapGuides(guides);
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      if (frame) view.stage.restoreFrame(id);
      else view.stage.rendererFor(id)?.restore(id);
      view.overlay.setSnapGuides([]);
      view.overlay.invalidate();
      if (commit && moved) view.editor.edit([{ op: "update_style", nodeId: id, styles: solve(pointer).styles }], "Resize");
    },
  };
}

/**
 * Proportionally resizes multiple selected layers or artboards together around their combined bounding box.
 * Supports `Shift` aspect-ratio lock, `Alt` resize-from-center, smart snap guides, and commits one atomic patch batch.
 */
export function groupResizeGesture(view: CanvasView, selection: readonly string[], handle: Handle, start: PointerState): Gesture {
  const { doc, pageId } = view.editor.state;
  const ids = topMost(doc, selection).filter((id) => !isLocked(doc, id));
  if (ids.length === 0) return { move() {}, end() {} };
  if (ids.length === 1) return resizeGesture(view, ids[0]!, handle, start);

  const cam = view.camera.camera;
  const zoom = cam.z;
  const rectOfCanvas = (targetId: string): Rect | null => {
    const r = view.overlay.rectOf(targetId);
    return r ? screenRectToCanvas(r, cam) : null;
  };

  const members: GroupMemberSnapshot[] = [];
  for (const id of ids) {
    const frame = doc.frames[id];
    const element = view.stage.elementOf(id);
    if (!element) continue;
    const canvasRect = frame ? { x: frame.x, y: frame.y, width: frame.width, height: frame.height } : rectOfCanvas(id);
    if (!canvasRect) continue;
    const style = getComputedStyle(element);
    const kind: GroupMemberSnapshot["kind"] = frame ? "frame" : style.position === "absolute" ? "free" : "flow";
    const node = doc.nodes[id]!;
    const parentEl = node.parentId ? view.stage.styledElementOf(node.parentId) : null;
    const parentAxis = kind === "flow" && parentEl && getComputedStyle(parentEl).display.includes("flex") ? flowAxis(parentEl) : null;
    members.push({
      id,
      kind,
      rect: canvasRect,
      originLeft: frame?.x ?? (Number.parseFloat(style.left) || 0),
      originTop: frame?.y ?? (Number.parseFloat(style.top) || 0),
      parentAxis,
    });
  }

  const fromGroup = unionRects(members.map((member) => member.rect));
  if (!fromGroup || members.length === 0) return { move() {}, end() {} };

  const minGroup = members.some((member) => member.kind === "frame") ? 8 : 2;
  const snapTargets = collectSnapTargets(doc, pageId, ids, rectOfCanvas, { includeSiblings: zoom >= 0.5 });
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");

  const solve = (pointer: PointerState) => {
    const dx = (pointer.client.x - start.client.x) / zoom;
    const dy = (pointer.client.y - start.client.y) / zoom;
    const raw = computeResizeRect(fromGroup, handle, dx, dy, { shift: pointer.shift, alt: pointer.alt, minWidth: minGroup, minHeight: minGroup });
    const corner = (east || west) && (north || south);
    const bypass = snapBypassedForResize(pointer) || (pointer.shift && corner);
    const snapped = computeResizeSnap(raw, handle, snapTargets, {
      zoom,
      bypass,
      minWidth: minGroup,
      minHeight: minGroup,
      fromCenter: pointer.alt,
      origin: fromGroup,
    });
    return {
      updates: computeGroupMemberStyles(members, fromGroup, snapped.rect, handle),
      guides: snapped.guides,
    };
  };

  return {
    cursor: `${handle}-resize`,
    move(pointer) {
      const { updates, guides } = solve(pointer);
      for (const item of updates) {
        if (item.kind === "frame" && item.frameRect) view.stage.previewFrame(item.id, item.frameRect);
        else view.stage.rendererFor(item.id)?.preview(item.id, item.styles as Record<string, string | null>);
      }
      view.overlay.setSnapGuides(guides);
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      for (const member of members) {
        if (member.kind === "frame") view.stage.restoreFrame(member.id);
        else view.stage.rendererFor(member.id)?.restore(member.id);
      }
      view.overlay.setSnapGuides([]);
      view.overlay.invalidate();
      if (!commit || !moved) return;
      const { updates } = solve(pointer);
      const ops: LayerPatchOp[] = updates.map((item) => ({ op: "update_style", nodeId: item.id, styles: item.styles }));
      view.editor.edit(ops, "Resize");
    },
  };
}

/** Drags one side of the padding, or both opposite sides with Alt. Also used for the gap of a flex box. */
export function spacingGesture(view: CanvasView, id: string, what: { readonly side: Side } | { readonly gap: "x" | "y" }, start: PointerState): Gesture {
  const element = view.stage.styledElementOf(id)!;
  const computed = getComputedStyle(element);
  const zoom = view.camera.camera.z;
  const own = view.editor.state.doc.nodes[id]!.styles;
  const gapName = "gap" in what && own[what.gap === "x" ? "column-gap" : "row-gap"] !== undefined ? (what.gap === "x" ? "column-gap" : "row-gap") : "gap";
  const read = (name: string) => Number.parseFloat(computed.getPropertyValue(name)) || 0;
  const from = "side" in what ? read(`padding-${what.side}`) : read(what.gap === "x" ? "column-gap" : "row-gap");
  const opposite: Record<Side, Side> = { top: "bottom", bottom: "top", left: "right", right: "left" };
  const styles = ({ client, shift, alt }: PointerState): Record<string, string> => {
    const dx = (client.x - start.client.x) / zoom;
    const dy = (client.y - start.client.y) / zoom;
    const amount = "side" in what ? { left: dx, right: -dx, top: dy, bottom: -dy }[what.side] : what.gap === "x" ? dx : dy;
    const step = shift ? 8 : 1;
    const value = `${Math.max(0, round((from + amount) / step) * step)}px`;
    if (!("side" in what)) return { [gapName]: value };
    return { [`padding-${what.side}`]: value, ...(alt ? { [`padding-${opposite[what.side]}`]: value } : {}) };
  };
  view.overlay.root.dataset.spacing = "side" in what ? "padding" : "gap";
  return {
    cursor: ("side" in what ? what.side === "left" || what.side === "right" : what.gap === "x") ? "ew-resize" : "ns-resize",
    move(pointer) {
      view.stage.rendererFor(id)?.preview(id, styles(pointer));
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      delete view.overlay.root.dataset.spacing;
      view.stage.rendererFor(id)?.restore(id);
      view.overlay.invalidate();
      if (commit && moved) view.editor.edit([{ op: "update_style", nodeId: id, styles: styles(pointer) }], "side" in what ? "Change padding" : "Change gap");
    },
  };
}

/** Selects what the rectangle touches: artboards on the canvas, or the siblings inside the box where it began. */
export function marqueeGesture(view: CanvasView, startId: string | null, start: PointerState): Gesture {
  const { doc, selection } = view.editor.state;
  const a = view.local(start.client);
  const layersIn = (area: Rect): string[] => {
    let scope = startId;
    while (scope && doc.nodes[scope]) {
      const rect = view.overlay.rectOf(scope);
      if (doc.nodes[scope]!.children.length > 0 && rect && containsPoint(rect, area) && containsPoint(rect, { x: area.x + area.width, y: area.y + area.height })) break;
      const up: string | null = doc.nodes[scope]!.parentId;
      if (!up) break;
      scope = up;
    }
    const page = doc.pages.find((item) => item.id === view.editor.state.pageId);
    const ids = scope ? doc.nodes[scope]!.children : page?.frameIds ?? [];
    return ids.filter((id) => {
      const rect = view.overlay.rectOf(id);
      return rect && !isLocked(doc, id) && intersects(rect, area);
    });
  };
  const result = ({ client, shift }: PointerState) => {
    const found = layersIn(between(a, view.local(client)));
    return shift ? [...new Set([...selection, ...found])] : found;
  };
  return {
    move(pointer) {
      view.overlay.setMarquee(between(a, view.local(pointer.client)), result(pointer));
    },
    end(commit, moved, pointer) {
      const found = commit && moved ? result(pointer) : null;
      view.overlay.setMarquee(null);
      if (found) view.editor.select(found);
      else if (commit && !start.shift) view.editor.select(startId ? [startId] : []);
    },
  };
}

const SIZE_ON_CLICK = { width: 160, height: 96 };

/** Draws a new artboard, box or text. A click puts a box or text into the flow, a drag places it exactly where it was drawn. */
export function createGesture(view: CanvasView, tool: "frame" | "box" | "text", start: PointerState): Gesture {
  const { doc, pageId } = view.editor.state;
  const a = view.local(start.client);
  const area = (pointer: PointerState) => between(a, view.local(pointer.client));
  const finish = (ops: LayerPatchOp[], label: string, editText: boolean) => {
    const result = view.editor.edit(ops, label, ({ created }) => created);
    view.editor.set({ tool: "select" });
    const id = result?.created[0];
    if (editText && id) view.editText(id);
  };
  return {
    cursor: "crosshair",
    move(pointer) {
      view.overlay.setMarquee(area(pointer), []);
    },
    end(commit, moved, pointer) {
      view.overlay.setMarquee(null);
      if (!commit) return;
      const rect = area(pointer);
      const zoom = view.camera.camera.z;
      if (tool === "frame") {
        const at = toCanvas(view.camera.camera, rect);
        const size = moved ? { width: round(rect.width / zoom), height: round(rect.height / zoom) } : { width: 1440, height: 900 };
        finish([{ op: "insert", parentId: pageId, node: { tag: "section", name: "Artboard", styles: { left: round(at.x), top: round(at.y), ...size, background: "#ffffff" } } }], "Add artboard", false);
        return;
      }
      const hit = view.stage.hit(start.client.x, start.client.y);
      let parentId: string | null = hit?.id ?? null;
      while (parentId && !canHold(doc, parentId)) parentId = doc.nodes[parentId]?.parentId ?? null;
      const parent = parentId ? view.stage.styledElementOf(parentId) : null;
      if (!parentId || !parent) {
        view.editor.toast("Draw on an artboard", { detail: "Boxes and text need an artboard. Press F to draw one." });
        return;
      }
      const looks: StyleInput = tool === "text" ? { "font-size": 16 } : { background: "#e2e4e8", "border-radius": 8 };
      const node = { tag: tool === "text" ? "p" : "div", ...(tool === "text" ? { text: "Text" } : { name: "Box" }) };
      if (!moved) {
        const drop = findDrop(doc, view.stage, view.overlay, start.client, []);
        const styles = tool === "text" ? looks : { ...looks, ...SIZE_ON_CLICK, "flex-shrink": 0 };
        const [op] = drop ? [drop] : [{ parentId, beforeId: null }];
        const siblings = doc.nodes[op.parentId]!.children;
        const at = op.beforeId ? siblings.indexOf(op.beforeId) : siblings.length;
        finish([{ op: "insert", parentId: op.parentId, index: at, node: { ...node, styles } }], tool === "text" ? "Add text" : "Add box", tool === "text");
        return;
      }
      const box = view.overlay.toLocal(parent.getBoundingClientRect());
      const ops: LayerPatchOp[] = [];
      if (!doc.frames[parentId] && getComputedStyle(parent).position === "static") ops.push({ op: "update_style", nodeId: parentId, styles: { position: "relative" } });
      const styles: StyleInput = {
        ...looks, position: "absolute", left: round((rect.x - box.x) / zoom - parent.clientLeft), top: round((rect.y - box.y) / zoom - parent.clientTop), width: round(rect.width / zoom),
        ...(tool === "box" ? { height: round(rect.height / zoom) } : {}),
      };
      finish([...ops, { op: "insert", parentId, node: { ...node, styles } }], tool === "text" ? "Add text" : "Add box", tool === "text");
    },
  };
}
