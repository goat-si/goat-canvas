import { describe, expect, it } from "vitest";
import { dominantAxis, tidyShifts } from "../../src/core/arrange.ts";

const item = (id: string, x: number, y: number, width: number, height: number) => ({ id, rect: { x, y, width, height } });

describe("auto tidy geometry", () => {
  it("chooses the longer axis", () => {
    expect(dominantAxis([item("a", 0, 0, 80, 20), item("b", 120, 10, 80, 20)])).toBe("x");
    expect(dominantAxis([item("a", 0, 0, 20, 80), item("b", 10, 120, 20, 80)])).toBe("y");
  });

  it("keeps order, removes overlap, and cross-aligns", () => {
    const source = [
      item("a", 10, 0, 40, 20),
      item("b", 80, 30, 20, 20),
      item("c", 140, 10, 30, 20),
    ];
    const shifts = tidyShifts(source, "x");
    expect(Object.fromEntries(shifts.map(({ id, x, y }) => [id, [x, y]]))).toEqual({
      a: [0, 15], b: [5, -15], c: [0, 5],
    });
    const placed = shifts.map(({ id, x, y }) => {
      const current = source.find((entry) => entry.id === id)!;
      return { id, x: current.rect.x + x, y: current.rect.y + y, width: current.rect.width };
    });
    expect(placed[0]!.x + placed[0]!.width).toBeLessThanOrEqual(placed[1]!.x - 16);
    expect(placed[1]!.x + placed[1]!.width).toBeLessThanOrEqual(placed[2]!.x - 16);
    expect(new Set(placed.map(({ y }) => y + 10))).toEqual(new Set([25]));
  });
});
