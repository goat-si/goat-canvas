import { isLocked, topMost } from "../core/tree.ts";
import type { ArtboardFrame, LayerPatchOp, StyleInput } from "../core/types.ts";
import { type Point, type Rect, toCanvas } from "../renderer/camera.ts";
import type { CanvasView } from "./canvasView.ts";
import { canHold, type DropTarget, findDrop, flowAxis, moveOps } from "./drop.ts";
import { containsPoint, type Handle, intersects, type Side } from "./overlay.ts";

export interface PointerState {
  /** Browser window coordinates. */
  readonly client: Point;
  readonly shift: boolean;
  readonly alt: boolean;
}

/** A pointer action from press to release. `move` runs inside an animation frame and only writes to the DOM. */
export interface Gesture {
  readonly cursor?: string;
  move(pointer: PointerState): void;
  end(commit: boolean, moved: boolean, pointer: PointerState): void;
}

const round = Math.round;
const between = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });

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
  const { doc } = view.editor.state;
  const frames = ids.map((id) => doc.frames[id]).filter((frame): frame is ArtboardFrame => Boolean(frame));
  const target = (frame: ArtboardFrame, { client, shift }: PointerState) => {
    let dx = (client.x - start.client.x) / view.camera.camera.z;
    let dy = (client.y - start.client.y) / view.camera.camera.z;
    if (shift) [dx, dy] = Math.abs(dx) > Math.abs(dy) ? [dx, 0] : [0, dy];
    return { ...frame, x: round(frame.x + dx), y: round(frame.y + dy) };
  };
  return {
    move(pointer) {
      for (const frame of frames) view.stage.previewFrame(frame.id, target(frame, pointer));
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      for (const frame of frames) view.stage.restoreFrame(frame.id);
      if (!commit || !moved) return;
      view.editor.edit(frames.map((frame) => {
        const { x, y } = target(frame, pointer);
        return { op: "update_style", nodeId: frame.id, styles: { left: x, top: y } };
      }), "Move artboard");
    },
  };
}

/** Free layers follow the pointer. Layers in the flow are carried to a new place in the tree. */
export function moveLayersGesture(view: CanvasView, selection: readonly string[], start: PointerState): Gesture {
  const { doc } = view.editor.state;
  const ids = topMost(doc, selection).filter((id) => !doc.frames[id] && !isLocked(doc, id));
  const parts = ids.map((id) => {
    const element = view.stage.styledElementOf(id)!;
    const style = getComputedStyle(element);
    return { id, element, free: style.position === "absolute", left: Number.parseFloat(style.left) || 0, top: Number.parseFloat(style.top) || 0 };
  });
  const free = parts.filter((part) => part.free);
  const flow = parts.filter((part) => !part.free).map((part) => part.id);
  let drop: DropTarget | null = null;
  const delta = ({ client, shift }: PointerState) => {
    let x = (client.x - start.client.x) / view.camera.camera.z;
    let y = (client.y - start.client.y) / view.camera.camera.z;
    if (shift) [x, y] = Math.abs(x) > Math.abs(y) ? [x, 0] : [0, y];
    return { x, y };
  };
  const clear = () => {
    for (const { id } of parts) view.stage.rendererFor(id)?.restore(id);
    view.overlay.setDrop(null, null);
  };
  return {
    cursor: "grabbing",
    move(pointer) {
      const { x, y } = delta(pointer);
      for (const { element, free: isFree } of parts) {
        element.style.translate = `${isFree ? round(x) : x}px ${isFree ? round(y) : y}px`;
        if (!isFree) element.style.opacity = "0.55";
      }
      if (flow.length > 0) {
        drop = findDrop(doc, view.stage, view.overlay, pointer.client, flow);
        view.overlay.setDrop(drop?.line ?? null, drop?.parentRect ?? null);
      }
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      clear();
      if (!commit || !moved) return;
      const { x, y } = delta(pointer);
      const ops: LayerPatchOp[] = free.map(({ id, left, top }) => ({ op: "update_style", nodeId: id, styles: { left: round(left + x), top: round(top + y), right: null, bottom: null } }));
      if (drop && doc.nodes[drop.parentId]) ops.push(...moveOps(doc, flow, drop.parentId, drop.beforeId));
      view.editor.edit(ops, "Move layer");
    },
  };
}

export function resizeGesture(view: CanvasView, id: string, handle: Handle, start: PointerState): Gesture {
  const { doc } = view.editor.state;
  const frame = doc.frames[id];
  const element = view.stage.elementOf(id)!;
  const bounds = element.getBoundingClientRect();
  const zoom = view.camera.camera.z;
  const from = { width: bounds.width / zoom, height: bounds.height / zoom };
  const style = getComputedStyle(element);
  const free = !frame && style.position === "absolute";
  const origin = { left: frame?.x ?? (Number.parseFloat(style.left) || 0), top: frame?.y ?? (Number.parseFloat(style.top) || 0) };
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");
  const node = doc.nodes[id]!;
  const parent = node.parentId ? view.stage.styledElementOf(node.parentId) : null;
  const parentAxis = parent && getComputedStyle(parent).display.includes("flex") ? flowAxis(parent) : null;

  const styles = ({ client, shift }: PointerState): StyleInput => {
    const dx = (client.x - start.client.x) / zoom;
    const dy = (client.y - start.client.y) / zoom;
    const least = frame ? 8 : 1;
    let width = Math.max(least, from.width + (east ? dx : west ? -dx : 0));
    let height = Math.max(least, from.height + (south ? dy : north ? -dy : 0));
    const corner = (east || west) && (north || south);
    if (shift && corner) {
      const scale = Math.max(width / from.width, height / from.height);
      width = from.width * scale;
      height = from.height * scale;
    }
    const next: Record<string, string | number | null> = {};
    if (east || west) next.width = `${round(width)}px`;
    if (north || south) next.height = `${round(height)}px`;
    if (frame || free) {
      if (west) next.left = `${round(origin.left + from.width - round(width))}px`;
      if (north) next.top = `${round(origin.top + from.height - round(height))}px`;
      if (free && west) next.right = null;
      if (free && north) next.bottom = null;
    } else if ((parentAxis === "x" && next.width) || (parentAxis === "y" && next.height)) {
      // A growing item ignores its size, so a size set by hand switches growing and shrinking off.
      Object.assign(next, { flex: "0 0 auto", "flex-grow": null, "flex-shrink": null, "flex-basis": null });
    }
    return next;
  };
  return {
    cursor: `${handle}-resize`,
    move(pointer) {
      const next = styles(pointer);
      if (frame) {
        const px = (value: unknown, fallback: number) => (value === undefined ? fallback : Number.parseFloat(String(value)));
        view.stage.previewFrame(id, { x: px(next.left, frame.x), y: px(next.top, frame.y), width: px(next.width, frame.width), height: px(next.height, frame.height) });
      } else view.stage.rendererFor(id)?.preview(id, next as Record<string, string | null>);
      view.overlay.invalidate();
    },
    end(commit, moved, pointer) {
      if (frame) view.stage.restoreFrame(id);
      else view.stage.rendererFor(id)?.restore(id);
      view.overlay.invalidate();
      if (commit && moved) view.editor.edit([{ op: "update_style", nodeId: id, styles: styles(pointer) }], "Resize");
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
