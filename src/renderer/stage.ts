import { drawingRoot, isLocked } from "../core/tree.ts";
import type { ArtboardFrame, CanvasDoc } from "../core/types.ts";
import type { Rect } from "./camera.ts";
import { FrameRenderer } from "./frameRenderer.ts";

export interface Hit {
  readonly frameId: string;
  readonly id: string;
}

interface Board {
  readonly renderer: FrameRenderer;
  readonly label: HTMLDivElement;
  frame: ArtboardFrame | null;
}

/** All artboards of the open page, as plain DOM inside the world element. */
export class Stage {
  private readonly world: HTMLElement;
  private readonly boards = new Map<string, Board>();
  doc: CanvasDoc | null = null;

  constructor(world: HTMLElement) {
    this.world = world;
  }

  render(doc: CanvasDoc, pageId: string): void {
    const page = doc.pages.find((item) => item.id === pageId);
    const ids = page?.frameIds.filter((id) => doc.frames[id]) ?? [];
    for (const [id, board] of this.boards) {
      if (ids.includes(id)) continue;
      board.renderer.host.remove();
      board.label.remove();
      this.boards.delete(id);
    }
    for (const id of ids) {
      const board = this.boards.get(id) ?? this.create(id);
      const frame = doc.frames[id]!;
      const node = doc.nodes[id]!;
      if (board.frame !== frame) this.place(board, frame);
      board.frame = frame;
      if (board.label.textContent !== node.name) board.label.textContent = node.name;
      board.renderer.host.hidden = board.label.hidden = Boolean(node.hidden);
      board.renderer.render(doc);
    }
    this.doc = doc;
  }

  destroy(): void {
    this.world.replaceChildren();
    this.boards.clear();
  }

  private create(id: string): Board {
    const renderer = new FrameRenderer(id);
    const label = document.createElement("div");
    label.className = "artboard-label";
    label.dataset.labelFor = id;
    this.world.append(renderer.host, label);
    const board = { renderer, label, frame: null };
    this.boards.set(id, board);
    return board;
  }

  private place(board: Board, rect: Rect): void {
    const { host } = board.renderer;
    host.style.cssText = `left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px`;
    board.label.style.left = `${rect.x}px`;
    board.label.style.top = `${rect.y}px`;
    board.label.style.setProperty("--board-width", `${rect.width}px`);
  }

  /** Moves or sizes an artboard on screen only. */
  previewFrame(id: string, rect: Rect): void {
    const board = this.boards.get(id);
    if (board) this.place(board, rect);
  }
  restoreFrame(id: string): void {
    const board = this.boards.get(id);
    if (board?.frame) this.place(board, board.frame);
  }

  rendererOf(frameId: string): FrameRenderer | null {
    return this.boards.get(frameId)?.renderer ?? null;
  }
  renderers(): FrameRenderer[] {
    return [...this.boards.values()].map((board) => board.renderer);
  }
  rendererFor(id: string): FrameRenderer | null {
    for (const { renderer } of this.boards.values()) if (renderer.elementOf(id)) return renderer;
    return null;
  }

  /** The element that stands for a layer on screen. For an artboard it is the host, which also has the artboard's size. */
  elementOf(id: string): HTMLElement | SVGElement | null {
    return this.boards.get(id)?.renderer.host ?? this.rendererFor(id)?.elementOf(id) ?? null;
  }

  /** The element that carries a layer's own styles. */
  styledElementOf(id: string): HTMLElement | SVGElement | null {
    return this.rendererFor(id)?.elementOf(id) ?? null;
  }

  frameAt(x: number, y: number): FrameRenderer | null {
    for (const element of document.elementsFromPoint(x, y)) {
      const id = element instanceof HTMLElement ? element.dataset.frameId : undefined;
      if (id && this.boards.has(id)) return this.boards.get(id)!.renderer;
    }
    return null;
  }

  /**
   * The deepest unlocked layer at a screen point. `skip` leaves out layers that are being dragged.
   * When `options.deep` is true (Cmd/Ctrl+Click), selects inner nested elements (including SVG descendants) directly.
   */
  hit(x: number, y: number, skip?: (id: string) => boolean, options?: { readonly deep?: boolean }): Hit | null {
    const renderer = this.frameAt(x, y);
    if (!renderer || !this.doc) return null;
    for (const element of renderer.shadow.elementsFromPoint(x, y)) {
      const id = element.getRootNode() === renderer.shadow ? element.getAttribute("data-layer-id") : null;
      if (!id || !this.doc.nodes[id]) continue;
      const target = options?.deep ? id : drawingRoot(this.doc, id);
      if (isLocked(this.doc, target) || skip?.(target)) continue;
      return { frameId: renderer.frameId, id: target };
    }
    return null;
  }
}
