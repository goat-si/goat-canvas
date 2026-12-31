import type { CanvasDoc } from "../core/types.ts";
import { type Camera, type Rect } from "../renderer/camera.ts";
import type { Handle } from "./overlay.ts";

/** Visual orientation of a snap alignment guide or distance redline. */
export type GuideAxis = "x" | "y";

export interface SnapTarget {
  readonly id: string;
  readonly kind: "sibling" | "parent" | "artboard";
  readonly rect: Rect;
}

export interface SnapGuideLine {
  /** `"x"` means a vertical line at `position`; `"y"` means a horizontal line at `position`. */
  readonly axis: GuideAxis;
  /** Canvas coordinate of the alignment line (`x` for vertical, `y` for horizontal). */
  readonly position: number;
  /** Canvas coordinate where the line segment begins on the perpendicular axis. */
  readonly start: number;
  /** Canvas coordinate where the line segment ends on the perpendicular axis. */
  readonly end: number;
  /** What edge/center matched (for styling or diagnostics). */
  readonly edge: "start" | "center" | "end";
  /** Optional canvas-px gap or alignment badge text (e.g. `"24"`). */
  readonly label?: string;
}

export interface SnapResult {
  readonly dx: number;
  readonly dy: number;
  readonly guides: readonly SnapGuideLine[];
}

export interface ResizeSnapResult {
  readonly rect: Rect;
  readonly guides: readonly SnapGuideLine[];
}

export interface SnapOptions {
  /** Current camera zoom, used to convert screen tolerance into canvas tolerance. */
  readonly zoom?: number;
  /** Screen-space snap radius in px (default `5`). */
  readonly screenThreshold?: number;
  /** Hard canvas-space snap cap in px so zoomed-out drags never jump too far (default `4`). */
  readonly maxCanvasThreshold?: number;
  /** When `true` (e.g. Alt/Option or Cmd/Ctrl held), returns zero delta and no guides. */
  readonly bypass?: boolean;
  /** When Shift axis-locks movement to `"x"` (horizontal) or `"y"` (vertical), snap only along that axis. */
  readonly lockAxis?: GuideAxis;
}

export type RedlineSide = "top" | "right" | "bottom" | "left";

export interface DistanceRedline {
  readonly side: RedlineSide;
  readonly axis: GuideAxis;
  /** Canvas-space start coordinate. */
  readonly x1: number;
  readonly y1: number;
  /** Canvas-space end coordinate. */
  readonly x2: number;
  readonly y2: number;
  /** Distance in canvas pixels (rounded integer). */
  readonly distance: number;
  /** Optional dashed extension line connecting misaligned edges cleanly. */
  readonly extension?: {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
  };
}

const DEFAULT_SCREEN_THRESHOLD = 5;
const DEFAULT_MAX_CANVAS_THRESHOLD = 4;

/** Converts a screen-space tolerance into a canvas-space threshold clamped for zoomed-out stability. */
export function snapThreshold(zoom = 1, screenThreshold = DEFAULT_SCREEN_THRESHOLD, maxCanvasThreshold = DEFAULT_MAX_CANVAS_THRESHOLD): number {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.min(maxCanvasThreshold, screenThreshold / safeZoom);
}

/** Converts a viewport-local screen rect to canvas coordinates using `camera`. */
export function screenRectToCanvas(rect: Rect, camera: Camera): Rect {
  const z = camera.z || 1;
  return {
    x: (rect.x - camera.x) / z,
    y: (rect.y - camera.y) / z,
    width: rect.width / z,
    height: rect.height / z,
  };
}

/** Converts a canvas-space rect into viewport-local screen coordinates. */
export function canvasRectToScreen(rect: Rect, camera: Camera): Rect {
  return {
    x: rect.x * camera.z + camera.x,
    y: rect.y * camera.z + camera.y,
    width: rect.width * camera.z,
    height: rect.height * camera.z,
  };
}

interface AxisAnchor {
  readonly value: number;
  readonly edge: "start" | "center" | "end";
  readonly perpStart: number;
  readonly perpEnd: number;
  readonly target: SnapTarget;
}

function anchorsFor(target: SnapTarget, axis: GuideAxis): AxisAnchor[] {
  const { rect } = target;
  if (axis === "x") {
    return [
      { value: rect.x, edge: "start", perpStart: rect.y, perpEnd: rect.y + rect.height, target },
      { value: rect.x + rect.width / 2, edge: "center", perpStart: rect.y, perpEnd: rect.y + rect.height, target },
      { value: rect.x + rect.width, edge: "end", perpStart: rect.y, perpEnd: rect.y + rect.height, target },
    ];
  }
  return [
    { value: rect.y, edge: "start", perpStart: rect.x, perpEnd: rect.x + rect.width, target },
    { value: rect.y + rect.height / 2, edge: "center", perpStart: rect.x, perpEnd: rect.x + rect.width, target },
    { value: rect.y + rect.height, edge: "end", perpStart: rect.x, perpEnd: rect.x + rect.width, target },
  ];
}

function movingPoints(rect: Rect, axis: GuideAxis): readonly { value: number; edge: "start" | "center" | "end" }[] {
  if (axis === "x") {
    return [
      { value: rect.x, edge: "start" },
      { value: rect.x + rect.width / 2, edge: "center" },
      { value: rect.x + rect.width, edge: "end" },
    ];
  }
  return [
    { value: rect.y, edge: "start" },
    { value: rect.y + rect.height / 2, edge: "center" },
    { value: rect.y + rect.height, edge: "end" },
  ];
}

/**
 * Computes X and Y snap deltas plus alignment guide lines for a moving bounding box in canvas coordinates.
 * Snaps left/center/right and top/middle/bottom to all candidate sibling, parent, and artboard targets.
 */
export function computeMoveSnap(moving: Rect, targets: readonly SnapTarget[], options: SnapOptions = {}): SnapResult {
  if (options.bypass || targets.length === 0) return { dx: 0, dy: 0, guides: [] };
  const threshold = snapThreshold(options.zoom, options.screenThreshold, options.maxCanvasThreshold);

  const solveAxis = (axis: GuideAxis): { delta: number; guides: SnapGuideLine[] } => {
    const anchors = targets.flatMap((target) => anchorsFor(target, axis));
    const points = movingPoints(moving, axis);
    let bestAbs = threshold + 1e-6;
    let bestDelta: number | null = null;
    for (const pt of points) {
      for (const anchor of anchors) {
        const delta = anchor.value - pt.value;
        const abs = Math.abs(delta);
        if (abs < bestAbs - 1e-6) {
          bestAbs = abs;
          bestDelta = delta;
        }
      }
    }
    if (bestDelta === null) return { delta: 0, guides: [] };

    const snappedRect: Rect = axis === "x" ? { ...moving, x: moving.x + bestDelta } : { ...moving, y: moving.y + bestDelta };
    const snappedPoints = movingPoints(snappedRect, axis);
    const guides: SnapGuideLine[] = [];
    const seen = new Set<string>();
    const perpStartMoving = axis === "x" ? snappedRect.y : snappedRect.x;
    const perpEndMoving = axis === "x" ? snappedRect.y + snappedRect.height : snappedRect.x + snappedRect.width;

    for (const pt of snappedPoints) {
      for (const anchor of anchors) {
        if (Math.abs(anchor.value - pt.value) > 0.5) continue;
        const pos = Math.round(anchor.value * 10) / 10;
        const key = `${axis}:${pos}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const start = Math.min(perpStartMoving, anchor.perpStart);
        const end = Math.max(perpEndMoving, anchor.perpEnd);
        const gap = Math.max(0, Math.round(Math.max(perpStartMoving - anchor.perpEnd, anchor.perpStart - perpEndMoving)));
        guides.push({
          axis,
          position: anchor.value,
          start,
          end,
          edge: anchor.edge,
          ...(gap > 0 ? { label: `${gap}px` } : {}),
        });
      }
    }
    return { delta: bestDelta, guides };
  };

  const x = options.lockAxis === "y" ? { delta: 0, guides: [] as SnapGuideLine[] } : solveAxis("x");
  const y = options.lockAxis === "x" ? { delta: 0, guides: [] as SnapGuideLine[] } : solveAxis("y");
  return { dx: x.delta, dy: y.delta, guides: [...x.guides, ...y.guides] };
}

/**
 * Computes snapped resize bounds for the active edges of `handle`.
 * When `fromCenter` is true, keeps the box centered around `origin` while snapping active edges.
 */
export function computeResizeSnap(
  candidate: Rect,
  handle: Handle,
  targets: readonly SnapTarget[],
  options: SnapOptions & { readonly minWidth?: number; readonly minHeight?: number; readonly fromCenter?: boolean; readonly origin?: Rect } = {},
): ResizeSnapResult {
  if (options.bypass || targets.length === 0) return { rect: candidate, guides: [] };
  const threshold = snapThreshold(options.zoom, options.screenThreshold, options.maxCanvasThreshold);
  const minWidth = options.minWidth ?? 1;
  const minHeight = options.minHeight ?? 1;
  const east = handle.includes("e");
  const west = handle.includes("w");
  const north = handle.includes("n");
  const south = handle.includes("s");

  let { x, y, width, height } = candidate;
  const guides: SnapGuideLine[] = [];

  if (east || west) {
    const anchors = targets.flatMap((target) => anchorsFor(target, "x"));
    const edgeVal = east ? x + width : x;
    let best: AnchorMatch | null = null;
    for (const anchor of anchors) {
      const delta = anchor.value - edgeVal;
      if (Math.abs(delta) <= threshold && (!best || Math.abs(delta) < Math.abs(best.delta))) {
        best = { delta, anchor };
      }
    }
    if (best) {
      if (options.fromCenter && options.origin) {
        const cx = options.origin.x + options.origin.width / 2;
        const nextW = Math.max(minWidth, Math.abs(best.anchor.value - cx) * 2);
        x = cx - nextW / 2;
        width = nextW;
      } else if (east) {
        width = Math.max(minWidth, best.anchor.value - x);
      } else {
        const right = x + width;
        const nextW = Math.max(minWidth, right - best.anchor.value);
        x = right - nextW;
        width = nextW;
      }
      const pos = east ? x + width : x;
      guides.push({
        axis: "x",
        position: pos,
        start: Math.min(y, best.anchor.perpStart),
        end: Math.max(y + height, best.anchor.perpEnd),
        edge: best.anchor.edge,
        label: `${Math.round(width)}px`,
      });
    }
  }

  if (north || south) {
    const anchors = targets.flatMap((target) => anchorsFor(target, "y"));
    const edgeVal = south ? y + height : y;
    let best: AnchorMatch | null = null;
    for (const anchor of anchors) {
      const delta = anchor.value - edgeVal;
      if (Math.abs(delta) <= threshold && (!best || Math.abs(delta) < Math.abs(best.delta))) {
        best = { delta, anchor };
      }
    }
    if (best) {
      if (options.fromCenter && options.origin) {
        const cy = options.origin.y + options.origin.height / 2;
        const nextH = Math.max(minHeight, Math.abs(best.anchor.value - cy) * 2);
        y = cy - nextH / 2;
        height = nextH;
      } else if (south) {
        height = Math.max(minHeight, best.anchor.value - y);
      } else {
        const bottom = y + height;
        const nextH = Math.max(minHeight, bottom - best.anchor.value);
        y = bottom - nextH;
        height = nextH;
      }
      const pos = south ? y + height : y;
      guides.push({
        axis: "y",
        position: pos,
        start: Math.min(x, best.anchor.perpStart),
        end: Math.max(x + width, best.anchor.perpEnd),
        edge: best.anchor.edge,
        label: `${Math.round(height)}px`,
      });
    }
  }

  return { rect: { x, y, width, height }, guides };
}

interface AnchorMatch {
  readonly delta: number;
  readonly anchor: AxisAnchor;
}

/**
 * Collects canvas-space snap targets (sibling layers, parent container, and artboard bounds)
 * once at gesture start so `pointermove` never performs DOM reads.
 */
export function collectSnapTargets(
  doc: CanvasDoc,
  pageId: string,
  movingIds: readonly string[],
  rectOfCanvas: (id: string) => Rect | null,
  options: { readonly includeSiblings?: boolean } = {},
): SnapTarget[] {
  const includeSiblings = options.includeSiblings ?? true;
  const movingSet = new Set(movingIds);
  const targets: SnapTarget[] = [];
  const seen = new Set<string>();
  const add = (id: string, kind: SnapTarget["kind"], rect: Rect | null) => {
    if (!rect || rect.width <= 0 || rect.height <= 0 || movingSet.has(id) || seen.has(id)) return;
    seen.add(id);
    targets.push({ id, kind, rect });
  };

  const movingFrames = movingIds.some((id) => Boolean(doc.frames[id]));
  if (movingFrames) {
    const page = doc.pages.find((item) => item.id === pageId);
    for (const frameId of page?.frameIds ?? []) {
      const frame = doc.frames[frameId];
      if (!frame || doc.nodes[frameId]?.hidden) continue;
      add(frameId, "artboard", { x: frame.x, y: frame.y, width: frame.width, height: frame.height });
    }
    return targets;
  }

  for (const id of movingIds) {
    const node = doc.nodes[id];
    const parentId = node?.parentId;
    if (!parentId) continue;
    const parent = doc.nodes[parentId];
    if (!parent) continue;
    const parentFrame = doc.frames[parentId];
    add(parentId, parentFrame ? "artboard" : "parent", parentFrame
      ? { x: parentFrame.x, y: parentFrame.y, width: parentFrame.width, height: parentFrame.height }
      : rectOfCanvas(parentId));

    // Also include the owning artboard if parent is a nested container.
    if (!parentFrame) {
      let cur = parent.parentId;
      while (cur && !doc.frames[cur]) cur = doc.nodes[cur]?.parentId ?? null;
      if (cur && doc.frames[cur]) {
        const frame = doc.frames[cur]!;
        add(cur, "artboard", { x: frame.x, y: frame.y, width: frame.width, height: frame.height });
      }
    }

    if (includeSiblings) {
      for (const siblingId of parent.children) {
        if (movingSet.has(siblingId) || doc.nodes[siblingId]?.hidden) continue;
        add(siblingId, "sibling", rectOfCanvas(siblingId));
      }
    }
  }
  return targets;
}

const containsRect = (outer: Rect, inner: Rect): boolean =>
  inner.x >= outer.x - 0.5 &&
  inner.y >= outer.y - 0.5 &&
  inner.x + inner.width <= outer.x + outer.width + 0.5 &&
  inner.y + inner.height <= outer.y + outer.height + 0.5;

/**
 * Computes Paper/Figma-style Alt/Option distance redline guides (`top`/`right`/`bottom`/`left`)
 * between `source` (selected layer/group) and `target` (hovered sibling, parent, or artboard)
 * in canvas coordinates.
 */
export function computeDistanceRedlines(source: Rect, target: Rect): DistanceRedline[] {
  const lines: DistanceRedline[] = [];
  const srcCx = source.x + source.width / 2;
  const srcCy = source.y + source.height / 2;
  const srcR = source.x + source.width;
  const srcB = source.y + source.height;
  const tgtR = target.x + target.width;
  const tgtB = target.y + target.height;

  // Case 1: One rect encloses the other -> measure all four inset distances.
  if (containsRect(target, source) || containsRect(source, target)) {
    const inner = containsRect(target, source) ? source : target;
    const outer = inner === source ? target : source;
    const cx = inner.x + inner.width / 2;
    const cy = inner.y + inner.height / 2;
    const top = Math.round(inner.y - outer.y);
    const bottom = Math.round(outer.y + outer.height - (inner.y + inner.height));
    const left = Math.round(inner.x - outer.x);
    const right = Math.round(outer.x + outer.width - (inner.x + inner.width));
    if (top > 0) lines.push({ side: "top", axis: "y", x1: cx, y1: outer.y, x2: cx, y2: inner.y, distance: top });
    if (bottom > 0) lines.push({ side: "bottom", axis: "y", x1: cx, y1: inner.y + inner.height, x2: cx, y2: outer.y + outer.height, distance: bottom });
    if (left > 0) lines.push({ side: "left", axis: "x", x1: outer.x, y1: cy, x2: inner.x, y2: cy, distance: left });
    if (right > 0) lines.push({ side: "right", axis: "x", x1: inner.x + inner.width, y1: cy, x2: outer.x + outer.width, y2: cy, distance: right });
    return lines;
  }

  // Case 2: Separated or partially overlapping rects -> measure horizontal and/or vertical gaps.
  // Horizontal gap:
  if (target.x >= srcR) {
    const dist = Math.round(target.x - srcR);
    if (dist > 0) {
      const overlapTop = Math.max(source.y, target.y);
      const overlapBottom = Math.min(srcB, tgtB);
      const y = overlapBottom > overlapTop ? (overlapTop + overlapBottom) / 2 : srcCy;
      const ext = overlapBottom <= overlapTop
        ? { x1: target.x, y1: Math.min(y, target.y), x2: target.x, y2: Math.max(y, tgtB) }
        : undefined;
      lines.push({ side: "right", axis: "x", x1: srcR, y1: y, x2: target.x, y2: y, distance: dist, ...(ext ? { extension: ext } : {}) });
    }
  } else if (source.x >= tgtR) {
    const dist = Math.round(source.x - tgtR);
    if (dist > 0) {
      const overlapTop = Math.max(source.y, target.y);
      const overlapBottom = Math.min(srcB, tgtB);
      const y = overlapBottom > overlapTop ? (overlapTop + overlapBottom) / 2 : srcCy;
      const ext = overlapBottom <= overlapTop
        ? { x1: tgtR, y1: Math.min(y, target.y), x2: tgtR, y2: Math.max(y, tgtB) }
        : undefined;
      lines.push({ side: "left", axis: "x", x1: tgtR, y1: y, x2: source.x, y2: y, distance: dist, ...(ext ? { extension: ext } : {}) });
    }
  }

  // Vertical gap:
  if (target.y >= srcB) {
    const dist = Math.round(target.y - srcB);
    if (dist > 0) {
      const overlapLeft = Math.max(source.x, target.x);
      const overlapRight = Math.min(srcR, tgtR);
      const x = overlapRight > overlapLeft ? (overlapLeft + overlapRight) / 2 : srcCx;
      const ext = overlapRight <= overlapLeft
        ? { x1: Math.min(x, target.x), y1: target.y, x2: Math.max(x, tgtR), y2: target.y }
        : undefined;
      lines.push({ side: "bottom", axis: "y", x1: x, y1: srcB, x2: x, y2: target.y, distance: dist, ...(ext ? { extension: ext } : {}) });
    }
  } else if (source.y >= tgtB) {
    const dist = Math.round(source.y - tgtB);
    if (dist > 0) {
      const overlapLeft = Math.max(source.x, target.x);
      const overlapRight = Math.min(srcR, tgtR);
      const x = overlapRight > overlapLeft ? (overlapLeft + overlapRight) / 2 : srcCx;
      const ext = overlapRight <= overlapLeft
        ? { x1: Math.min(x, target.x), y1: tgtB, x2: Math.max(x, tgtR), y2: tgtB }
        : undefined;
      lines.push({ side: "top", axis: "y", x1: x, y1: tgtB, x2: x, y2: source.y, distance: dist, ...(ext ? { extension: ext } : {}) });
    }
  }

  // Case 3: Partial overlap on both axes (no gap on either axis) -> show signed edge offsets.
  if (lines.length === 0) {
    const top = Math.round(Math.abs(source.y - target.y));
    const left = Math.round(Math.abs(source.x - target.x));
    const right = Math.round(Math.abs(srcR - tgtR));
    const bottom = Math.round(Math.abs(srcB - tgtB));
    if (top > 0) lines.push({ side: "top", axis: "y", x1: srcCx, y1: Math.min(source.y, target.y), x2: srcCx, y2: Math.max(source.y, target.y), distance: top });
    if (bottom > 0) lines.push({ side: "bottom", axis: "y", x1: srcCx, y1: Math.min(srcB, tgtB), x2: srcCx, y2: Math.max(srcB, tgtB), distance: bottom });
    if (left > 0) lines.push({ side: "left", axis: "x", x1: Math.min(source.x, target.x), y1: srcCy, x2: Math.max(source.x, target.x), y2: srcCy, distance: left });
    if (right > 0) lines.push({ side: "right", axis: "x", x1: Math.min(srcR, tgtR), y1: srcCy, x2: Math.max(srcR, tgtR), y2: srcCy, distance: right });
  }

  return lines;
}
