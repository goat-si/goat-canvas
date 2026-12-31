import { isLocked } from "../core/tree.ts";
import type { Point, Rect } from "../renderer/camera.ts";
import type { Stage } from "../renderer/stage.ts";
import type { Editor } from "../state/editor.ts";

export const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export type Handle = (typeof HANDLES)[number];
export type Side = "top" | "right" | "bottom" | "left";
const SIDES: readonly Side[] = ["top", "right", "bottom", "left"];
const PULSE_MS = 1800;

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

function place(element: HTMLElement, rect: Rect | null): void {
  element.hidden = !rect;
  if (!rect) return;
  element.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
  element.style.width = `${rect.width}px`;
  element.style.height = `${rect.height}px`;
}

export interface GapHandle {
  readonly rect: Rect;
  readonly axis: "x" | "y";
}

/**
 * Everything drawn over the artboards: outlines, handles, guides, pulses and the panels that follow a layer. It lives in
 * screen space and is written once a frame from the real positions of the layers, so React has no part in movement.
 */
export class Overlay {
  readonly root: HTMLElement;
  private readonly viewport: HTMLElement;
  private readonly stage: Stage;
  private readonly editor: Editor;
  private readonly zoom: () => number;
  private frame = 0;
  private readonly hover: HTMLDivElement;
  private readonly frameBox: HTMLDivElement;
  private readonly size: HTMLDivElement;
  private readonly marquee: HTMLDivElement;
  private readonly drop: HTMLDivElement;
  private readonly dropParent: HTMLDivElement;
  private readonly outlines: HTMLDivElement[] = [];
  private readonly pads = new Map<Side, HTMLDivElement>();
  private readonly gaps: HTMLDivElement[] = [];
  private readonly pulses = new Map<HTMLDivElement, string>();
  private readonly followers = new Map<HTMLElement, () => void>();
  private hoverId: string | null = null;
  private marked: readonly string[] | null = null;
  /** While a gesture runs, handles and panels stay out of the way. */
  busy = false;

  constructor(root: HTMLElement, viewport: HTMLElement, stage: Stage, editor: Editor, zoom: () => number) {
    this.root = root;
    this.viewport = viewport;
    this.stage = stage;
    this.editor = editor;
    this.zoom = zoom;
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
    for (const side of SIDES) this.pads.set(side, box(root, `ov-pad ov-pad-${side === "top" || side === "bottom" ? "y" : "x"}`, { pad: side }));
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

  /** Keeps `element` in place next to a layer. `write` runs after every change of the camera or the layout. */
  follow(element: HTMLElement, write: () => void): () => void {
    this.followers.set(element, write);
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

  gapHandles(id: string): GapHandle[] {
    const element = this.stage.styledElementOf(id);
    if (!element) return [];
    const style = getComputedStyle(element);
    if (!style.display.includes("flex")) return [];
    const axis = style.flexDirection.startsWith("row") ? "x" : "y";
    const rects = [...element.children].filter((child) => getComputedStyle(child).position !== "absolute").map((child) => this.toLocal(child.getBoundingClientRect())).filter((rect) => rect.width + rect.height > 0).sort((a, b) => a[axis] - b[axis]);
    const found: GapHandle[] = [];
    for (let i = 1; i < rects.length; i += 1) {
      const a = rects[i - 1]!;
      const b = rects[i]!;
      const start = axis === "x" ? a.x + a.width : a.y + a.height;
      const between = b[axis] - start;
      const cross = axis === "x" ? { top: Math.max(a.y, b.y), end: Math.min(a.y + a.height, b.y + b.height) } : { top: Math.max(a.x, b.x), end: Math.min(a.x + a.width, b.x + b.width) };
      if (between < -1 || cross.end <= cross.top) continue;
      found.push({ axis, rect: axis === "x" ? { x: start, y: cross.top, width: between, height: cross.end - cross.top } : { x: cross.top, y: start, width: cross.end - cross.top, height: between } });
    }
    return found;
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
    const single = ids.length === 1 && !this.marked ? ids[0]! : null;
    ids.forEach((_id, i) => {
      this.outlines[i] ??= box(this.root, "ov-outline");
      place(this.outlines[i], rects[i] ?? null);
    });
    for (const spare of this.outlines.slice(ids.length)) spare.hidden = true;
    place(this.hover, this.hoverId && !this.busy && !ids.includes(this.hoverId) && !editingId ? this.rectOf(this.hoverId) : null);

    const rect = single ? rects[0] ?? null : null;
    const locked = single ? isLocked(doc, single) : false;
    place(this.frameBox, rect && !editingId ? rect : null);
    this.frameBox.classList.toggle("is-locked", locked);
    this.frameBox.classList.toggle("is-small", Boolean(rect && (rect.width < 28 || rect.height < 28)));
    this.size.hidden = !rect || Boolean(editingId);
    if (rect) {
      const element = this.stage.elementOf(single!)!;
      const zoom = this.zoom();
      this.size.textContent = `${Math.round(rect.width / zoom)} × ${Math.round(rect.height / zoom)}`;
      this.size.style.transform = `translate(${rect.x + rect.width / 2}px, ${rect.y + rect.height + 6}px) translateX(-50%)`;
      this.placeSpacing(single!, rect, element, locked || Boolean(editingId) || tool !== "select");
    } else this.hideSpacing();

    for (const [element, id] of this.pulses) place(element, this.rectOf(id));
    for (const write of this.followers.values()) write();
  };

  private hideSpacing(): void {
    for (const pad of this.pads.values()) pad.hidden = true;
    for (const gap of this.gaps) gap.hidden = true;
  }

  private placeSpacing(id: string, rect: Rect, element: Element, off: boolean): void {
    const styled = this.stage.styledElementOf(id) ?? element;
    const node = this.editor.state.doc.nodes[id];
    if (off || !node || node.children.length === 0 || node.tag === "svg" || (this.busy && !this.root.dataset.spacing) || rect.width < 60 || rect.height < 40) {
      this.hideSpacing();
      return;
    }
    const style = getComputedStyle(styled);
    const zoom = this.zoom();
    for (const side of SIDES) {
      const value = Number.parseFloat(style.getPropertyValue(`padding-${side}`)) * zoom;
      const horizontal = side === "top" || side === "bottom";
      const depth = Math.max(value, 0);
      const pad = this.pads.get(side)!;
      place(pad, horizontal
        ? { x: rect.x, y: side === "top" ? rect.y : rect.y + rect.height - depth, width: rect.width, height: depth }
        : { x: side === "left" ? rect.x : rect.x + rect.width - depth, y: rect.y, width: depth, height: rect.height });
    }
    const gaps = this.gapHandles(id);
    gaps.forEach((gap, i) => {
      this.gaps[i] ??= box(this.root, "ov-gap");
      this.gaps[i].dataset.gap = gap.axis;
      place(this.gaps[i], gap.rect);
    });
    for (const spare of this.gaps.slice(gaps.length)) spare.hidden = true;
  }
}
