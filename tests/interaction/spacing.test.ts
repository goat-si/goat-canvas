import { describe, expect, it } from "vitest";
import { flexGaps } from "../../src/interaction/spacing.ts";

describe("flex gap geometry in screen pixels", () => {
  it("keeps zero gaps distinct across two touching, reversed rows", () => {
    const items = [
      { x: 20, y: 15, width: 30, height: 15 }, { x: 0, y: 15, width: 20, height: 15 },
      { x: 20, y: 0, width: 30, height: 15 }, { x: 0, y: 0, width: 20, height: 15 },
    ];
    expect(flexGaps(items, "x", true)).toEqual([
      { axis: "x", rect: { x: 20, y: 0, width: 0, height: 15 } },
      { axis: "x", rect: { x: 20, y: 15, width: 0, height: 15 } },
      { axis: "y", rect: { x: 0, y: 15, width: 50, height: 0 } },
    ]);
  });

  it("uses the common span of unequal children and lines in a wrapped column", () => {
    const items = [
      { x: 42, y: 12, width: 18, height: 16 }, { x: 12.5, y: 25, width: 12, height: 9 },
      { x: 10, y: 8, width: 20, height: 10 },
    ];
    expect(flexGaps(items, "y", true)).toEqual([
      { axis: "y", rect: { x: 12.5, y: 18, width: 12, height: 7 } },
      { axis: "x", rect: { x: 30, y: 12, width: 12, height: 16 } },
    ]);
  });

  it("does not invent gaps for overlapping items or unrelated edges", () => {
    const a = { x: 0, y: 0, width: 16, height: 12 };
    expect(flexGaps([a], "x", false)).toEqual([]);
    expect(flexGaps([a, { ...a, x: 10 }], "x", false)).toEqual([]);
    expect(flexGaps([a, { ...a, x: 20, y: 20 }], "x", false)).toEqual([]);
  });
});
