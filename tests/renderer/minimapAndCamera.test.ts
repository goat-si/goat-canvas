// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createDoc } from "../../src/core/pages.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { CanvasView } from "../../src/interaction/canvasView.ts";
import { listenToKeyboard } from "../../src/interaction/keyboard.ts";
import {
  clampZoom, computeDotGrid, dotGridStyle, MAX_ZOOM, MIN_ZOOM, viewportRectInCanvas, wheelZoomFactor,
} from "../../src/renderer/camera.ts";
import { CameraController } from "../../src/renderer/cameraController.ts";
import {
  computeMinimapLayout, MinimapController, minimapPointToCanvas, projectMinimap, projectRectToMinimap,
} from "../../src/renderer/minimap.ts";
import { Editor } from "../../src/state/editor.ts";

describe("minimap projection math & interactive SVG controller", () => {
  const frames = [
    { id: "f1", x: 0, y: 0, width: 1440, height: 900, name: "Desktop" },
    { id: "f2", x: 1600, y: 0, width: 390, height: 844, name: "Mobile" },
  ];

  it("projects all artboards and live viewport rect and round-trips minimap points to canvas coordinates", () => {
    const camera = { x: -100, y: -50, z: 0.5 };
    const viewportSize = { width: 1000, height: 700 };
    const minimapSize = { width: 200, height: 120 };
    const proj = projectMinimap(frames, camera, viewportSize, minimapSize, 10);

    expect(proj.frames).toHaveLength(2);
    // Every projected frame fits inside the minimap bounds.
    for (const item of proj.frames) {
      expect(item.rect.x).toBeGreaterThanOrEqual(0);
      expect(item.rect.y).toBeGreaterThanOrEqual(0);
      expect(item.rect.x + item.rect.width).toBeLessThanOrEqual(minimapSize.width + 0.5);
      expect(item.rect.y + item.rect.height).toBeLessThanOrEqual(minimapSize.height + 0.5);
    }

    // Round-trip: projecting a frame center to minimap and mapping back recovers the canvas center.
    const f1Mini = projectRectToMinimap(proj.layout, frames[0]!);
    const back = minimapPointToCanvas(proj.layout, { x: f1Mini.x + f1Mini.width / 2, y: f1Mini.y + f1Mini.height / 2 });
    expect(back.x).toBeCloseTo(720, 3);
    expect(back.y).toBeCloseTo(450, 3);
  });

  it("keeps viewport indicator visibly clickable even at 800% zoom", () => {
    const camera = { x: 0, y: 0, z: MAX_ZOOM };
    const proj = projectMinimap(frames, camera, { width: 800, height: 600 }, { width: 180, height: 120 });
    expect(proj.viewport.width).toBeGreaterThanOrEqual(8);
    expect(proj.viewport.height).toBeGreaterThanOrEqual(6);
  });

  it("handles click and drag-to-pan on MinimapController without layout jump", () => {
    const container = document.createElement("div");
    document.body.append(container);
    let camera = { x: 0, y: 0, z: 1 };
    const pans: Array<{ x: number; y: number }> = [];
    const controller = new MinimapController(container, {
      width: 200,
      height: 120,
      getFrames: () => frames,
      getCamera: () => camera,
      getViewportSize: () => ({ width: 800, height: 600 }),
      onPanToCanvas: (pt) => {
        pans.push(pt);
        camera = { x: 400 - pt.x * camera.z, y: 300 - pt.y * camera.z, z: camera.z };
      },
    });

    controller.svg.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 120, right: 200, bottom: 120, x: 0, y: 0, toJSON() { return {}; } }) as DOMRect;
    expect(container.querySelectorAll("[data-minimap-frame]")).toHaveLength(2);
    expect(container.querySelector('[data-testid="minimap-viewport"]')).not.toBeNull();

    const layoutBefore = computeMinimapLayout(frames, viewportRectInCanvas(camera, { width: 800, height: 600 }), { width: 200, height: 120 }, 10);
    const f2Center = projectRectToMinimap(layoutBefore, frames[1]!);
    const clickX = f2Center.x + f2Center.width / 2;
    const clickY = f2Center.y + f2Center.height / 2;

    controller.svg.dispatchEvent(new PointerEvent("pointerdown", { clientX: clickX, clientY: clickY, button: 0, pointerId: 1, bubbles: true }));
    expect(pans.length).toBe(1);
    expect(pans[0]!.x).toBeCloseTo(1600 + 195, 0);
    expect(pans[0]!.y).toBeCloseTo(422, 0);

    controller.svg.dispatchEvent(new PointerEvent("pointermove", { clientX: clickX - 10, clientY: clickY + 5, button: 0, pointerId: 1, bubbles: true }));
    controller.svg.dispatchEvent(new PointerEvent("pointerup", { clientX: clickX - 10, clientY: clickY + 5, button: 0, pointerId: 1, bubbles: true }));
    expect(pans.length).toBe(2);

    controller.destroy();
    container.remove();
  });
});

describe("camera helpers — pinch inertia clamping, shortcuts & adaptive dot-grid", () => {
  it("clamps zoom to 5%–800% and bounds single-event pinch/wheel spikes", () => {
    expect(clampZoom(0.001)).toBe(MIN_ZOOM);
    expect(clampZoom(25)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);

    const hugeZoomIn = wheelZoomFactor({ deltaY: -5000, deltaX: 0, deltaMode: 0, ctrlKey: true });
    const hugeZoomOut = wheelZoomFactor({ deltaY: 5000, deltaX: 0, deltaMode: 0, ctrlKey: true });
    expect(hugeZoomIn).toBeLessThanOrEqual(Math.exp(0.35) + 1e-6);
    expect(hugeZoomOut).toBeGreaterThanOrEqual(Math.exp(-0.35) - 1e-6);
    expect(wheelZoomFactor({ deltaY: Number.NaN, deltaX: 0, deltaMode: 0, ctrlKey: true })).toBe(1);
  });

  it("adapts dot-grid octave spacing smoothly from 5% to 800% zoom with phase-locked offsets", () => {
    for (const z of [0.05, 0.25, 0.5, 1, 2, 4, 8]) {
      const metrics = computeDotGrid({ x: -137, y: 243, z });
      expect(metrics.screenStep).toBeGreaterThanOrEqual(14 - 1e-6);
      expect(metrics.screenStep).toBeLessThanOrEqual(40 + 1e-6);
      expect(metrics.offsetX).toBeGreaterThanOrEqual(0);
      expect(metrics.offsetX).toBeLessThan(metrics.screenStep);
      expect(metrics.offsetY).toBeGreaterThanOrEqual(0);
      expect(metrics.offsetY).toBeLessThan(metrics.screenStep);
    }
    const style = dotGridStyle({ x: 12, y: 24, z: 1 });
    expect(style.backgroundImage).toContain("radial-gradient");
    expect(style.backgroundSize).toBe("20.00px 20.00px");
    expect(style.backgroundPosition).toBe("12.00px 4.00px");
  });

  it("supports Shift+0 (100%), Shift+1 (fit), Shift+2 (selection) shortcuts and panToCanvasPoint", () => {
    const base = createDoc("Keys");
    const pageId = base.pages[0]!.id;
    const { doc } = applyLayerPatches(base, [
      { op: "insert", parentId: pageId, node: { id: "f1", tag: "section", name: "F1", styles: { left: 0, top: 0, width: 600, height: 400 } } },
    ]);
    const editor = new Editor(doc);
    const viewStub = {
      editor,
      text: { active: false },
      fitPage: vi.fn(),
      fitSelection: vi.fn(),
      zoomTo100: vi.fn(),
      zoomBy: vi.fn(),
      zoomTo: vi.fn(),
    } as unknown as CanvasView;

    const stop = listenToKeyboard(viewStub);
    dispatchEvent(new KeyboardEvent("keydown", { key: ")", code: "Digit0", shiftKey: true, cancelable: true }));
    dispatchEvent(new KeyboardEvent("keydown", { key: "!", code: "Digit1", shiftKey: true, cancelable: true }));
    dispatchEvent(new KeyboardEvent("keydown", { key: "@", code: "Digit2", shiftKey: true, cancelable: true }));
    expect(viewStub.zoomTo100).toHaveBeenCalledWith(true);
    expect(viewStub.fitPage).toHaveBeenCalledWith(true);
    expect(viewStub.fitSelection).toHaveBeenCalledTimes(1);
    stop();

    const world = document.createElement("div");
    const controller = new CameraController(world);
    controller.set({ x: 0, y: 0, z: 2 });
    controller.panToCanvasPoint({ x: 500, y: 300 }, { width: 800, height: 600 });
    expect(controller.camera).toEqual({ x: -600, y: -300, z: 2 });
    controller.destroy();
  });
});
