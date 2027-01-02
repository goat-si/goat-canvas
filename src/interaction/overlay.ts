import { readStudioLocale, translate as translateTo } from "../app/locale.ts";
import { isLocked } from "../core/tree.ts";
import { type Camera, type Point, type Rect, unionRects } from "../renderer/camera.ts";
import type { Stage } from "../renderer/stage.ts";
import type { Editor } from "../state/editor.ts";
import { gripOffset, measureSpacing, type SpacingHandle } from "./spacing.ts";
import { computeDistanceRedlines, type DistanceRedline, screenRectToCanvas, type SnapGuideLine } from "./snapGuides.ts";

const translate = (words: string) => translateTo(words, readStudioLocale());

export const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export type Handle = (typeof HANDLES)[number];
export type Side = "top" | "right" | "bottom" | "left";
const PULSE_MS = 1800;
const GUIDE_COLOR = "var(--danger, #f24822)";
const BADGE_STYLE = "position:absolute;top:0;left:0;padding:1px 4px;border-radius:3px;background:var(--danger,#f24822);color:var(--on-solid);font:600 12px/16px var(--font,system-ui,sans-serif);font-variant-numeric:tabular-nums;white-space:nowrap;pointer-events:none;z-index:4";

export function containsPoint(rect: Rect, point: Point): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}
export const intersects = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function box(parent: HTMLElement, className: string, data: Record<string, string> = {}): HTMLDivElement {
  const element = document.createElement("div");
  element.className = className;
  Object.assign(element.dataset, data);
  element.hidden = true;
  parent.append(element);
  return element;
}

function hide(element: HTMLElement, hidden = true): void {
  if (element.hidden !== hidden) element.hidden = hidden;
}

function place(element: HTMLElement, rect: Rect | null): void {
  hide(element, !rect);
  if (!rect) return;
  element.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
  if (element.style.width !== `${rect.width}px`) element.style.width = `${rect.width}px`;
  if (element.style.height !== `${rect.height}px`) element.style.height = `${rect.height}px`;
}

export interface GapHandle {
  readonly rect: Rect;
  readonly axis: "x" | "y";
}

/**
 * Everything drawn over the artboards: outlines, handles, snap guides, distance redlines, pulses and the panels that
 * follow a layer. It lives in screen space and is written once a frame from the real positions of the layers, so React
 * has no part in movement.
 */
export class Overlay {
  readonly root: HTMLElement;
  private readonly viewport: HTMLElement;
  private readonly stage: Stage;
  private readonly editor: Editor;
  private readonly zoom: () => number;
  private readonly cameraOf: () => Camera;
  private frame = 0;
  private readonly hover: HTMLDivElement;
  private readonly frameBox: HTMLDivElement;
  private readonly size: HTMLDivElement;
  private readonly marquee: HTMLDivElement;
  private readonly drop: HTMLDivElement;
  private readonly dropParent: HTMLDivElement;
  private readonly outlines: HTMLDivElement[] = [];
  private readonly snapLines: HTMLDivElement[] = [];
  private readonly snapBadges: HTMLDivElement[] = [];
  private readonly redlineEls: HTMLDivElement[] = [];
  private readonly redlineExts: HTMLDivElement[] = [];
  private readonly redlineBadges: HTMLDivElement[] = [];
  private readonly spacing: HTMLDivElement[] = [];
  private spacingCount = 0;
  private readonly pulses = new Map<HTMLDivElement, string>();
  private readonly halos = new Map<string, HTMLDivElement>();
  private readonly followers = new Map<HTMLElement, () => (() => void) | undefined>();
  private hoverId: string | null = null;
  private marked: readonly string[] | null = null;
  private snapGuides: readonly SnapGuideLine[] = [];
  private altMeasure = false;
  private explicitRedlines: readonly DistanceRedline[] | null = null;
  /** While a gesture runs, handles and panels stay out of the way. */
  busy = false;

  constructor(root: HTMLElement, viewport: HTMLElement, stage: Stage, editor: Editor, zoom: () => number, cameraOf?: () => Camera) {
    this.root = root;
    this.viewport = viewport;
    this.stage = stage;
    this.editor = editor;
    this.zoom = zoom;
    this.cameraOf = cameraOf ?? (() => ({ x: 0, y: 0, z: zoom() }));
    this.dropParent = box(root, "ov-drop-parent");
    this.hover = box(root, "ov-hover");
    this.frameBox = box(root, "ov-box");
    this.frameBox.dataset.testid = "selection-box";
    for (const handle of HANDLES) {
      const element = document.createElement("div");
      element.className = `ov-handle ov-${handle}`;
      element.dataset.handle = handle;
      this.frameBox.append(element);
    }
    this.size = box(root, "ov-size");
    this.marquee = box(root, "ov-marquee");
    this.drop = box(root, "ov-drop");
  }

  /** Runs `write` once in the next frame, together with everything else that waits. */
  invalidate = (): void => {
    if (!this.frame) this.frame = requestAnimationFrame(this.update);
  };

  setHover(id: string | null): void {
    if (this.hoverId === id) return;
    this.hoverId = id;
    this.invalidate();
  }
  setMarquee(rect: Rect | null, marked: readonly string[] | null = null): void {
    place(this.marquee, rect);
    this.marked = marked;
    this.invalidate();
  }
  setDrop(line: Rect | null, parent: Rect | null): void {
    place(this.drop, line);
    place(this.dropParent, parent);
  }
  setSnapGuides(guides: readonly SnapGuideLine[]): void {
    if (guides.length === 0 && this.snapGuides.length === 0) return;
    this.snapGuides = guides;
    this.renderSnapGuides();
  }
  setAltMeasure(active: boolean): void {
    if (this.altMeasure === active) return;
    this.altMeasure = active;
    this.invalidate();
  }
  setRedlines(lines: readonly DistanceRedline[] | null): void {
    this.explicitRedlines = lines;
    this.renderRedlines(lines ?? []);
  }
  getCamera(): Camera {
    return this.cameraOf();
  }

  /** Keeps `element` in place next to a layer. Read all anchors before moving any of them. */
  follow(element: HTMLElement, measure: () => (() => void) | undefined): () => void {
    this.followers.set(element, measure);
    this.invalidate();
    return () => this.followers.delete(element);
  }

  pulse(ids: readonly string[]): void {
    const { doc } = this.editor.state;
    const shown = ids.filter((id) => this.rectOf(id));
    // Many changes at once are shown by their artboards. A flicker of forty outlines helps nobody.
    const targets = shown.length > 24 ? [...new Set(shown.map((id) => this.stage.rendererFor(id)?.frameId ?? id))] : shown;
    for (const id of targets) {
      const element = box(this.root, "ov-pulse", { testid: "pulse", pulseFor: id });
      element.append(Object.assign(document.createElement("span"), { textContent: doc.nodes[id]?.name ?? "" }));
      this.pulses.set(element, id);
      setTimeout(() => {
        this.pulses.delete(element);
        element.remove();
      }, PULSE_MS);
    }
    this.invalidate();
  }

  /** A quiet frame around each place where an agent is at work, until it is done or has been silent for a while. */
  showWorking(): void {
    const marks = new Map(this.editor.working.active().map((mark) => [mark.id, mark]));
    for (const [id, element] of this.halos) {
      if (marks.has(id)) continue;
      this.halos.delete(id);
      element.remove();
    }
    for (const { id, label } of marks.values()) {
      let element = this.halos.get(id);
      if (!element) {
        element = box(this.root, "ov-working", { testid: "working", workingFor: id });
        element.append(document.createElement("span"));
        this.halos.set(id, element);
      }
      element.firstElementChild!.textContent = label ?? translate("Agent working");
    }
    this.invalidate();
  }

  toLocal(rect: DOMRect): Rect {
    const origin = this.viewport.getBoundingClientRect();
    return { x: rect.left - origin.left, y: rect.top - origin.top, width: rect.width, height: rect.height };
  }
  /** Where a layer is on screen, relative to the viewport. null when it has no box. */
  rectOf(id: string): Rect | null {
    const element = this.stage.elementOf(id);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0 ? null : this.toLocal(rect);
  }

  destroy(): void {
    cancelAnimationFrame(this.frame);
    this.root.replaceChildren();
  }

  private readonly update = (): void => {
    this.frame = 0;
    const { selection, editingId, tool, doc } = this.editor.state;
    const ids = this.marked ?? selection;
    const rects = ids.map((id) => this.rectOf(id));
    const validRects = rects.filter((rect): rect is Rect => rect !== null);
    const single = ids.length === 1 && !this.marked ? ids[0]! : null;
    const multi = ids.length > 1 && !this.marked;
    const rect = single ? rects[0] ?? null : multi ? unionRects(validRects) : null;
    const locked = single ? isLocked(doc, single) : multi ? ids.every((id) => isLocked(doc, id)) : false;
    const spacing = single && rect && !locked && !editingId && tool === "select" && (!this.busy || this.root.dataset.spacing)
      ? this.readSpacing(single, rect) : [];
    const hover = this.hoverId && !this.busy && !ids.includes(this.hoverId) && !editingId ? this.rectOf(this.hoverId) : null;
    // A pulse can outlive the start of a drag. Late geometry reads here used to
    // force a style calculation after drawing the selection on every move.
    const pulses = Array.from(this.pulses, ([element, id]) => ({ element, rect: this.rectOf(id) }));
    const halos = Array.from(this.halos, ([id, element]) => ({ element, rect: this.rectOf(id) }));
    const followers = Array.from(this.followers.values(), (measure) => measure());
    ids.forEach((_id, i) => {
      this.outlines[i] ??= box(this.root, "ov-outline");
      place(this.outlines[i], rects[i] ?? null);
    });
    for (const spare of this.outlines.slice(ids.length)) hide(spare);
    place(this.hover, hover);

    place(this.frameBox, rect && !editingId ? rect : null);
    this.frameBox.classList.toggle("is-locked", locked);
    this.frameBox.classList.toggle("is-group", multi);
    this.frameBox.classList.toggle("is-small", Boolean(rect && (rect.width < 28 || rect.height < 28)));
    this.frameBox.style.boxShadow = multi ? "inset 0 0 0 1px var(--select, #1463e6)" : "";
    hide(this.size, !rect || Boolean(editingId));
    if (rect) {
      const zoom = this.zoom();
      const caption = `${Math.round(rect.width / zoom)} × ${Math.round(rect.height / zoom)}`;
      if (this.size.textContent !== caption) this.size.textContent = caption;
      this.size.style.transform = `translate(${rect.x + rect.width / 2}px, ${rect.y + rect.height + 6}px) translateX(-50%)`;
    }
    this.placeSpacing(rect, spacing);

    if (!this.busy) this.renderSnapGuides();
    this.updateRedlines(rect, ids, Boolean(editingId));

    for (const pulse of pulses) place(pulse.element, pulse.rect);
    for (const halo of halos) place(halo.element, halo.rect);
    for (const write of followers) write?.();
  };

  private renderSnapGuides(): void {
    const cam = this.cameraOf();
    const guides = this.snapGuides;
    let badgeIndex = 0;
    for (let i = 0; i < guides.length; i += 1) {
      const guide = guides[i]!;
      let line = this.snapLines[i];
      if (!line) {
        line = box(this.root, "ov-snap-guide", { testid: "snap-guide" });
        line.style.cssText = `position:absolute;top:0;left:0;background:${GUIDE_COLOR};pointer-events:none;z-index:3`;
        this.snapLines[i] = line;
      }
      if (line.dataset.axis !== guide.axis) line.dataset.axis = guide.axis;
      if (line.dataset.edge !== guide.edge) line.dataset.edge = guide.edge;
      const pos = Math.round(guide.position * cam.z + (guide.axis === "x" ? cam.x : cam.y));
      const start = Math.round(guide.start * cam.z + (guide.axis === "x" ? cam.y : cam.x));
      const end = Math.round(guide.end * cam.z + (guide.axis === "x" ? cam.y : cam.x));
      const length = Math.max(1, end - start);
      place(line, guide.axis === "x" ? { x: pos, y: start, width: 1, height: length } : { x: start, y: pos, width: length, height: 1 });

      if (guide.label) {
        let badge = this.snapBadges[badgeIndex];
        if (!badge) {
          badge = box(this.root, "ov-snap-badge", { testid: "snap-badge" });
          badge.style.cssText = BADGE_STYLE;
          this.snapBadges[badgeIndex] = badge;
        }
        if (badge.textContent !== guide.label) badge.textContent = guide.label;
        hide(badge, false);
        const mid = start + length / 2;
        badge.style.transform = guide.axis === "x"
          ? `translate(${pos + 6}px, ${Math.round(mid)}px) translateY(-50%)`
          : `translate(${Math.round(mid)}px, ${pos - 18}px) translateX(-50%)`;
        badgeIndex += 1;
      }
    }
    for (const spare of this.snapLines.slice(guides.length)) hide(spare);
    for (const spare of this.snapBadges.slice(badgeIndex)) hide(spare);
  }

  private updateRedlines(selectionRect: Rect | null, ids: readonly string[], editing: boolean): void {
    if (this.explicitRedlines !== null) {
      this.renderRedlines(this.explicitRedlines);
      return;
    }
    if (!this.altMeasure || this.busy || editing || !selectionRect || ids.length === 0) {
      this.renderRedlines([]);
      return;
    }
    const { doc } = this.editor.state;
    let targetRect: Rect | null = null;
    if (this.hoverId && !ids.includes(this.hoverId)) {
      targetRect = this.rectOf(this.hoverId);
    }
    if (!targetRect) {
      const parentId = doc.nodes[ids[0]!]?.parentId ?? null;
      if (parentId) targetRect = this.rectOf(parentId);
    }
    if (!targetRect) {
      this.renderRedlines([]);
      return;
    }
    const cam = this.cameraOf();
    const lines = computeDistanceRedlines(screenRectToCanvas(selectionRect, cam), screenRectToCanvas(targetRect, cam));
    this.renderRedlines(lines);
  }

  private renderRedlines(lines: readonly DistanceRedline[]): void {
    const cam = this.cameraOf();
    let extIndex = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      let seg = this.redlineEls[i];
      if (!seg) {
        seg = box(this.root, "ov-redline", { testid: "redline" });
        seg.style.cssText = `position:absolute;top:0;left:0;background:${GUIDE_COLOR};pointer-events:none;z-index:3`;
        this.redlineEls[i] = seg;
      }
      if (seg.dataset.side !== line.side) seg.dataset.side = line.side;
      const sx1 = Math.round(line.x1 * cam.z + cam.x);
      const sy1 = Math.round(line.y1 * cam.z + cam.y);
      const sx2 = Math.round(line.x2 * cam.z + cam.x);
      const sy2 = Math.round(line.y2 * cam.z + cam.y);
      const rect: Rect = line.axis === "x"
        ? { x: Math.min(sx1, sx2), y: sy1, width: Math.max(1, Math.abs(sx2 - sx1)), height: 1 }
        : { x: sx1, y: Math.min(sy1, sy2), width: 1, height: Math.max(1, Math.abs(sy2 - sy1)) };
      place(seg, rect);

      let badge = this.redlineBadges[i];
      if (!badge) {
        badge = box(this.root, "ov-redline-badge", { testid: "redline-badge" });
        badge.style.cssText = BADGE_STYLE;
        this.redlineBadges[i] = badge;
      }
      if (badge.dataset.side !== line.side) badge.dataset.side = line.side;
      if (badge.textContent !== `${line.distance}`) badge.textContent = `${line.distance}`;
      hide(badge, false);
      const midX = (sx1 + sx2) / 2;
      const midY = (sy1 + sy2) / 2;
      badge.style.transform = line.axis === "x"
        ? `translate(${Math.round(midX)}px, ${Math.round(midY - 18)}px) translateX(-50%)`
        : `translate(${Math.round(midX + 6)}px, ${Math.round(midY)}px) translateY(-50%)`;

      if (line.extension) {
        let ext = this.redlineExts[extIndex];
        if (!ext) {
          ext = box(this.root, "ov-redline-ext", { testid: "redline-ext" });
          ext.style.cssText = `position:absolute;top:0;left:0;pointer-events:none;z-index:2;opacity:0.65`;
          this.redlineExts[extIndex] = ext;
        }
        const ex1 = Math.round(line.extension.x1 * cam.z + cam.x);
        const ey1 = Math.round(line.extension.y1 * cam.z + cam.y);
        const ex2 = Math.round(line.extension.x2 * cam.z + cam.x);
        const ey2 = Math.round(line.extension.y2 * cam.z + cam.y);
        const vertical = Math.abs(ey2 - ey1) >= Math.abs(ex2 - ex1);
        ext.style.borderLeft = vertical ? `1px dashed ${GUIDE_COLOR}` : "none";
        ext.style.borderTop = vertical ? "none" : `1px dashed ${GUIDE_COLOR}`;
        place(ext, vertical
          ? { x: ex1, y: Math.min(ey1, ey2), width: 1, height: Math.max(1, Math.abs(ey2 - ey1)) }
          : { x: Math.min(ex1, ex2), y: ey1, width: Math.max(1, Math.abs(ex2 - ex1)), height: 1 });
        extIndex += 1;
      }
    }
    for (const spare of this.redlineEls.slice(lines.length)) hide(spare);
    for (const spare of this.redlineBadges.slice(lines.length)) hide(spare);
    for (const spare of this.redlineExts.slice(extIndex)) hide(spare);
  }

  private readSpacing(id: string, rect: Rect): SpacingHandle[] {
    const node = this.editor.state.doc.nodes[id];
    if (!node || node.tag === "svg" || rect.width < 48 || rect.height < 40) return [];
    const element = this.stage.styledElementOf(id);
    if (!element || (!node.children.length && !node.styles.display?.includes("flex"))) return [];
    return measureSpacing(element, rect, this.zoom(), this.viewport.getBoundingClientRect());
  }

  private placeSpacing(bounds: Rect | null, handles: SpacingHandle[]): void {
    let count = 0;
    if (bounds) for (const handle of handles) {
      const { rect, side, axis, value } = handle;
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      if (!containsPoint(bounds, { x, y })) continue;
      let band = this.spacing[count++];
      if (!band) {
        band = box(this.root, "ov-spacing");
        band.append(document.createElement("div"));
        this.spacing.push(band);
      }
      place(band, rect);
      const grip = band.firstElementChild as HTMLElement;
      const offset = gripOffset(handle, bounds, handles);
      grip.style.left = `${offset.x}px`;
      grip.style.top = `${offset.y}px`;
      grip.className = `ov-${side ? "pad" : "gap"} ov-grip-${axis}`;
      if (side) {
        delete grip.dataset.gap;
        grip.dataset.pad = side;
      } else {
        delete grip.dataset.pad;
        grip.dataset.gap = axis;
      }
      grip.dataset.value = value;
    }
    for (let i = count; i < this.spacingCount; i++) {
      const band = this.spacing[i]!;
      hide(band);
      const grip = band.firstElementChild as HTMLElement;
      delete grip.dataset.gap;
      delete grip.dataset.pad;
    }
    this.spacingCount = count;
  }
}
