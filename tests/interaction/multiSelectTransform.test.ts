// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createDoc } from "../../src/core/pages.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasView } from "../../src/interaction/canvasView.ts";
import {
  computeGroupMemberStyles, computeResizeRect, groupResizeGesture, moveLayersGesture, type PointerState,
} from "../../src/interaction/gestures.ts";
import { PointerEngine } from "../../src/interaction/pointerEngine.ts";
import { Editor } from "../../src/state/editor.ts";

function makeRect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x, y, width, height, top: y, left: x, right: x + width, bottom: y + height,
    toJSON() {
      return { x, y, width, height };
    },
  } as DOMRect;
}

function buildMultiSelectFixture() {
  const base = createDoc("Group");
  const pageId = base.pages[0]!.id;
  const { doc } = applyLayerPatches(base, [
    {
      op: "insert",
      parentId: pageId,
      node: {
        id: "board",
        tag: "section",
        name: "Board",
        styles: { left: 0, top: 0, width: 800, height: 600, background: "#ffffff" },
        children: [
          { id: "a", tag: "div", name: "Box A", styles: { position: "absolute", left: 40, top: 50, width: 100, height: 80 } },
          { id: "b", tag: "div", name: "Box B", styles: { position: "absolute", left: 200, top: 150, width: 100, height: 100 } },
          {
            id: "parent",
            tag: "div",
            name: "Parent",
            styles: { position: "absolute", left: 400, top: 50, width: 200, height: 200 },
            children: [
              { id: "nested", tag: "div", name: "Nested", styles: { position: "absolute", left: 20, top: 20, width: 60, height: 40 } },
            ],
          },
        ],
      },
    },
  ]);

  const editor = new Editor(doc);
  editor.set({ selection: ["a", "b"] });

  const domElements = new Map<string, HTMLDivElement>();
  const rects: Record<string, { x: number; y: number; width: number; height: number }> = {
    board: { x: 0, y: 0, width: 800, height: 600 },
    a: { x: 40, y: 50, width: 100, height: 80 },
    b: { x: 200, y: 150, width: 100, height: 100 },
    parent: { x: 400, y: 50, width: 200, height: 200 },
    nested: { x: 420, y: 70, width: 60, height: 40 },
  };
  for (const [id, r] of Object.entries(rects)) {
    const el = document.createElement("div");
    el.style.position = "absolute";
    el.style.left = `${r.x}px`;
    el.style.top = `${r.y}px`;
    el.style.width = `${r.width}px`;
    el.style.height = `${r.height}px`;
    el.getBoundingClientRect = () => makeRect(r.x, r.y, r.width, r.height);
    document.body.append(el);
    domElements.set(id, el);
  }

  const previews: Array<{ id: string; styles: Record<string, string | null> }> = [];
  const restored: string[] = [];
  const snapHistory: unknown[] = [];

  const viewport = document.createElement("div");
  viewport.setPointerCapture = () => {};
  viewport.hasPointerCapture = () => false;
  viewport.releasePointerCapture = () => {};
  viewport.focus = () => {};
  document.body.append(viewport);

  const rendererStub = {
    frameId: "board",
    preview: (id: string, styles: Record<string, string | null>) => previews.push({ id, styles }),
    restore: (id: string) => restored.push(id),
  };

  const view = {
    editor,
    viewport,
    camera: { camera: { x: 0, y: 0, z: 1 } },
    text: { active: false, finish: () => {} },
    local: (p: { x: number; y: number }) => p,
    overlay: {
      busy: false,
      root: document.createElement("div"),
      rectOf: (id: string) => rects[id] ?? null,
      invalidate: vi.fn(),
      setHover: vi.fn(),
      setDrop: vi.fn(),
      setSnapGuides: (guides: readonly unknown[]) => snapHistory.push(guides),
      setAltMeasure: vi.fn(),
    },
    stage: {
      elementOf: (id: string) => domElements.get(id) ?? null,
      styledElementOf: (id: string) => domElements.get(id) ?? null,
      rendererFor: () => rendererStub,
      previewFrame: vi.fn(),
      restoreFrame: vi.fn(),
      hit: vi.fn(),
    },
  } as unknown as CanvasView;

  const cleanup = () => {
    for (const el of domElements.values()) el.remove();
    viewport.remove();
  };

  return { editor, view, previews, restored, snapHistory, domElements, cleanup };
}

describe("resize modifiers — Shift aspect lock & Alt resize-from-center", () => {
  const origin = { x: 100, y: 100, width: 200, height: 100 };

  it("locks aspect ratio on corner resize when Shift is held", () => {
    const next = computeResizeRect(origin, "se", 100, 10, { shift: true });
    expect(next.width).toBeCloseTo(300, 4);
    expect(next.height).toBeCloseTo(150, 4);
    expect(next.width / next.height).toBeCloseTo(origin.width / origin.height, 4);
    expect(next.x).toBe(100);
    expect(next.y).toBe(100);
  });

  it("resizes symmetrically from center when Alt is held", () => {
    const next = computeResizeRect(origin, "e", 30, 0, { alt: true });
    expect(next.width).toBe(260);
    expect(next.x).toBe(70);
    expect(next.x + next.width / 2).toBeCloseTo(origin.x + origin.width / 2, 4);
    expect(next.height).toBe(100);
  });

  it("preserves both center and aspect ratio when Shift + Alt are held together", () => {
    const next = computeResizeRect(origin, "nw", -25, -5, { shift: true, alt: true });
    expect(next.width).toBeCloseTo(250, 4);
    expect(next.height).toBeCloseTo(125, 4);
    expect(next.x + next.width / 2).toBeCloseTo(origin.x + origin.width / 2, 4);
    expect(next.y + next.height / 2).toBeCloseTo(origin.y + origin.height / 2, 4);
  });
});

describe("multi-select group drag & proportional group resize", () => {
  it("drags multiple selected layers with zero commits during move and one atomic patch on pointerup", () => {
    const { editor, view, domElements, cleanup } = buildMultiSelectFixture();
    let commits = 0;
    editor.subscribe(() => {
      commits += 1;
    });

    const start: PointerState = { client: { x: 60, y: 60 }, shift: false, alt: true };
    const gesture = moveLayersGesture(view, ["a", "b"], start);
    gesture.move({ client: { x: 110, y: 90 }, shift: false, alt: true });
    // Strictly ZERO React/store commits during pointermove!
    expect(commits).toBe(0);
    expect(domElements.get("a")!.style.translate).toBe("50px 30px");
    expect(domElements.get("b")!.style.translate).toBe("50px 30px");

    gesture.end(true, true, { client: { x: 110, y: 90 }, shift: false, alt: true });
    expect(commits).toBe(1);
    expect(editor.state.doc.nodes.a!.styles).toMatchObject({ left: "90px", top: "80px" });
    expect(editor.state.doc.nodes.b!.styles).toMatchObject({ left: "250px", top: "180px" });
    expect(editor.state.history.past).toHaveLength(1);

    // Single undo reverts BOTH layers atomically.
    editor.undo();
    expect(editor.state.doc.nodes.a!.styles).toMatchObject({ left: "40px", top: "50px" });
    expect(editor.state.doc.nodes.b!.styles).toMatchObject({ left: "200px", top: "150px" });
    cleanup();
  });

  it("enforces Shift axis-lock during multi-layer drag", () => {
    const { editor, view, cleanup } = buildMultiSelectFixture();
    const start: PointerState = { client: { x: 60, y: 60 }, shift: true, alt: true };
    const gesture = moveLayersGesture(view, ["a", "b"], start);
    gesture.move({ client: { x: 120, y: 78 }, shift: true, alt: true });
    gesture.end(true, true, { client: { x: 120, y: 78 }, shift: true, alt: true });
    // Horizontal movement dominates -> Y stays locked!
    expect(editor.state.doc.nodes.a!.styles).toMatchObject({ left: "100px", top: "50px" });
    expect(editor.state.doc.nodes.b!.styles).toMatchObject({ left: "260px", top: "150px" });
    cleanup();
  });

  it("proportionally resizes multiple selected layers in one atomic patch batch", () => {
    const { editor, view, previews, cleanup } = buildMultiSelectFixture();
    let commits = 0;
    editor.subscribe(() => {
      commits += 1;
    });

    // Combined bounds of a (40,50,100,80) and b (200,150,100,100) is { x: 40, y: 50, width: 260, height: 200 }.
    // Dragging SE by (+260, +200) doubles width & height (sx=2, sy=2) with meta snap bypass.
    const start: PointerState = { client: { x: 300, y: 250 }, shift: false, alt: false, meta: true };
    const gesture = groupResizeGesture(view, ["a", "b"], "se", start);
    gesture.move({ client: { x: 560, y: 450 }, shift: false, alt: false, meta: true });
    expect(commits).toBe(0);
    expect(previews.length).toBeGreaterThanOrEqual(2);

    gesture.end(true, true, { client: { x: 560, y: 450 }, shift: false, alt: false, meta: true });
    expect(commits).toBe(1);
    expect(editor.state.history.past).toHaveLength(1);
    expect(editor.state.doc.nodes.a!.styles).toMatchObject({ left: "40px", top: "50px", width: "200px", height: "160px" });
    expect(editor.state.doc.nodes.b!.styles).toMatchObject({ left: "360px", top: "250px", width: "200px", height: "200px" });

    editor.undo();
    expect(editor.state.doc.nodes.a!.styles).toMatchObject({ left: "40px", top: "50px", width: "100px", height: "80px" });
    expect(editor.state.doc.nodes.b!.styles).toMatchObject({ left: "200px", top: "150px", width: "100px", height: "100px" });
    cleanup();
  });

  it("deduplicates parent+child selection and computes proportional member styles cleanly", () => {
    const updates = computeGroupMemberStyles(
      [
        { id: "f1", kind: "frame", rect: { x: 0, y: 0, width: 100, height: 100 }, originLeft: 0, originTop: 0, parentAxis: null },
        { id: "flow1", kind: "flow", rect: { x: 100, y: 0, width: 100, height: 100 }, originLeft: 0, originTop: 0, parentAxis: "x" },
      ],
      { x: 0, y: 0, width: 200, height: 100 },
      { x: 0, y: 0, width: 300, height: 100 },
      "e",
    );
    expect(updates[0]!.styles).toMatchObject({ left: "0px", width: "150px" });
    expect(updates[1]!.styles).toMatchObject({ width: "150px", flex: "0 0 auto" });
  });

  it("Cmd/Ctrl+Click deep-selects directly into a nested child even when its parent is already selected", () => {
    const { editor, view, cleanup } = buildMultiSelectFixture();
    editor.select(["parent"]);
    (view.stage.hit as ReturnType<typeof vi.fn>).mockImplementation((_x: number, _y: number, _skip: unknown, opts?: { deep?: boolean }) =>
      opts?.deep ? { frameId: "board", id: "nested" } : { frameId: "board", id: "nested" },
    );

    const engine = new PointerEngine(view);
    const down = new PointerEvent("pointerdown", { clientX: 430, clientY: 80, button: 0, pointerId: 1, metaKey: true, bubbles: true });
    view.viewport.dispatchEvent(down);
    expect(view.stage.hit).toHaveBeenCalledWith(430, 80, undefined, { deep: true });
    expect(editor.state.selection).toEqual(["nested"]);

    engine.destroy();
    cleanup();
  });
});
