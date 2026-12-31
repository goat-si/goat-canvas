// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { createDoc } from "../../src/core/pages.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { Overlay } from "../../src/interaction/overlay.ts";
import {
  collectSnapTargets, computeDistanceRedlines, computeMoveSnap, computeResizeSnap, type SnapTarget, snapThreshold,
} from "../../src/interaction/snapGuides.ts";
import { Stage } from "../../src/renderer/stage.ts";
import { Editor } from "../../src/state/editor.ts";

describe("snapGuides — live snap accuracy & bypass", () => {
  const targets: SnapTarget[] = [
    { id: "artboard", kind: "artboard", rect: { x: 0, y: 0, width: 800, height: 600 } },
    { id: "sib-a", kind: "sibling", rect: { x: 100, y: 120, width: 200, height: 100 } },
    { id: "sib-b", kind: "sibling", rect: { x: 420, y: 300, width: 160, height: 80 } },
  ];

  it("snaps moving layer to sibling left edge and artboard vertical center", () => {
    // Moving box left=102 (2px from sib-a.left=100), cy=298 (2px from artboard cy=300)
    const moving = { x: 102, y: 248, width: 80, height: 100 };
    const result = computeMoveSnap(moving, targets, { zoom: 1 });
    expect(result.dx).toBe(-2);
    expect(result.dy).toBe(2);
    expect(result.guides.some((g) => g.axis === "x" && g.position === 100)).toBe(true);
    expect(result.guides.some((g) => g.axis === "y" && g.position === 300 && g.edge === "center")).toBe(true);
  });

  it("snaps moving layer center to artboard horizontal center with distance badge", () => {
    // Artboard center is x=400. Box width=100 -> x=353 gives cx=403 (3px from 400).
    const moving = { x: 353, y: 40, width: 100, height: 50 };
    const result = computeMoveSnap(moving, targets, { zoom: 1 });
    expect(result.dx).toBe(-3);
    expect(result.guides.some((g) => g.axis === "x" && g.position === 400 && g.edge === "center")).toBe(true);
  });

  it("bypasses snapping completely when Alt or Cmd/Ctrl bypass is enabled", () => {
    const moving = { x: 102, y: 121, width: 80, height: 60 };
    const result = computeMoveSnap(moving, targets, { zoom: 1, bypass: true });
    expect(result.dx).toBe(0);
    expect(result.dy).toBe(0);
    expect(result.guides).toEqual([]);
  });

  it("only snaps along the unlocked axis when Shift axis-lock is active", () => {
    // Both x (2px off 100) and y (2px off 120) are within threshold, but lockAxis="x" locks Y.
    const moving = { x: 102, y: 122, width: 80, height: 60 };
    const horiz = computeMoveSnap(moving, targets, { zoom: 1, lockAxis: "x" });
    expect(horiz.dx).toBe(-2);
    expect(horiz.dy).toBe(0);
    expect(horiz.guides.every((g) => g.axis === "x")).toBe(true);

    const vert = computeMoveSnap(moving, targets, { zoom: 1, lockAxis: "y" });
    expect(vert.dx).toBe(0);
    expect(vert.dy).toBe(-2);
    expect(vert.guides.every((g) => g.axis === "y")).toBe(true);
  });

  it("clamps canvas snap threshold cleanly across zoomed-out and zoomed-in scales", () => {
    expect(snapThreshold(0.2)).toBe(4);
    expect(snapThreshold(1)).toBe(4);
    expect(snapThreshold(4)).toBeCloseTo(1.25, 5);
  });

  it("snaps active resize edges and supports Alt center-resize snapping", () => {
    // Resizing east edge near sib-a right edge (300)
    const snapped = computeResizeSnap({ x: 100, y: 120, width: 198, height: 100 }, "e", targets, { zoom: 1 });
    expect(snapped.rect.width).toBe(200);
    expect(snapped.guides).toHaveLength(1);
    expect(snapped.guides[0]).toMatchObject({ axis: "x", position: 300, label: "200px" });

    // Resize from center around origin {x:200, width:100} (cx=250): east edge 298 snaps to 300 -> width=100, x=200
    const centered = computeResizeSnap(
      { x: 202, y: 120, width: 96, height: 100 },
      "e",
      targets,
      { zoom: 1, fromCenter: true, origin: { x: 200, y: 120, width: 100, height: 100 } },
    );
    expect(centered.rect.x).toBe(200);
    expect(centered.rect.width).toBe(100);
  });

  it("collectSnapTargets includes siblings and artboard while excluding moving and hidden layers", () => {
    const base = createDoc("Snap");
    const pageId = base.pages[0]!.id;
    const { doc } = applyLayerPatches(base, [
      {
        op: "insert",
        parentId: pageId,
        node: {
          id: "board",
          tag: "section",
          name: "Board",
          styles: { left: 0, top: 0, width: 800, height: 600 },
          children: [
            { id: "moving", tag: "div", name: "Moving", styles: { position: "absolute", left: 20, top: 20, width: 60, height: 60 } },
            { id: "sib", tag: "div", name: "Sibling", styles: { position: "absolute", left: 200, top: 20, width: 80, height: 60 } },
            { id: "ghost", tag: "div", name: "Hidden", hidden: true, styles: { position: "absolute", left: 400, top: 20, width: 80, height: 60 } },
          ],
        },
      },
    ]);
    const rectMap: Record<string, { x: number; y: number; width: number; height: number }> = {
      moving: { x: 20, y: 20, width: 60, height: 60 },
      sib: { x: 200, y: 20, width: 80, height: 60 },
      ghost: { x: 400, y: 20, width: 80, height: 60 },
    };
    const collected = collectSnapTargets(doc, pageId, ["moving"], (id) => rectMap[id] ?? null);
    expect(collected.map((t) => `${t.kind}:${t.id}`).sort()).toEqual(["artboard:board", "sibling:sib"]);
  });
});

describe("snapGuides — Alt/Option distance redlines & zero-commit DOM overlay", () => {
  it("computes all four inset distances when target encloses selection", () => {
    const parent = { x: 0, y: 0, width: 400, height: 300 };
    const child = { x: 40, y: 24, width: 120, height: 80 };
    const lines = computeDistanceRedlines(child, parent);
    const bySide = Object.fromEntries(lines.map((line) => [line.side, line.distance]));
    expect(bySide).toEqual({ top: 24, right: 240, bottom: 196, left: 40 });
  });

  it("computes sibling gap distances and extension guides when misaligned", () => {
    const a = { x: 40, y: 40, width: 100, height: 60 };
    const b = { x: 180, y: 150, width: 100, height: 60 };
    const lines = computeDistanceRedlines(a, b);
    const bySide = Object.fromEntries(lines.map((line) => [line.side, line]));
    expect(bySide.right?.distance).toBe(40);
    expect(bySide.right?.extension).toBeDefined();
    expect(bySide.bottom?.distance).toBe(50);
    expect(bySide.bottom?.extension).toBeDefined();
  });

  it("renders snap guides and distance redlines directly into Overlay DOM with zero editor state commits", () => {
    const editor = new Editor(createDoc("Overlay"));
    let commits = 0;
    editor.subscribe(() => {
      commits += 1;
    });
    const viewport = document.createElement("div");
    const world = document.createElement("div");
    const overlayRoot = document.createElement("div");
    document.body.append(viewport);
    viewport.append(world, overlayRoot);

    const stage = new Stage(world);
    const overlay = new Overlay(overlayRoot, viewport, stage, editor, () => 1, () => ({ x: 10, y: 20, z: 1 }));
    overlay.setSnapGuides([{ axis: "x", position: 100, start: 40, end: 200, edge: "start", label: "24px" }]);
    overlay.setRedlines(computeDistanceRedlines({ x: 40, y: 24, width: 120, height: 80 }, { x: 0, y: 0, width: 400, height: 300 }));

    expect(commits).toBe(0);
    const snapEl = overlayRoot.querySelector('[data-testid="snap-guide"]') as HTMLElement | null;
    const snapBadge = overlayRoot.querySelector('[data-testid="snap-badge"]') as HTMLElement | null;
    expect(snapEl?.hidden).toBe(false);
    expect(snapEl?.style.transform).toBe("translate(110px, 60px)");
    expect(snapBadge?.textContent).toBe("24px");

    const redlineBadges = [...overlayRoot.querySelectorAll('[data-testid="redline-badge"]')].filter((el) => !(el as HTMLElement).hidden);
    expect(redlineBadges.map((el) => `${(el as HTMLElement).dataset.side}:${el.textContent}`).sort()).toEqual([
      "bottom:196",
      "left:40",
      "right:240",
      "top:24",
    ]);

    overlay.setSnapGuides([]);
    overlay.setRedlines([]);
    expect(snapEl?.hidden).toBe(true);
    expect(commits).toBe(0);
    overlay.destroy();
    viewport.remove();
  });
});
