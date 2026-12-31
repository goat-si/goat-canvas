import { describe, expect, it } from "vitest";
import { changeCorner, formatGradient, parseBlur, parseFillGradient, parseShadows, reverseGradient } from "../../src/panels/paint.ts";

describe("inspector effects", () => {
  it("does not reinterpret tokens, expressions or invalid lengths as shadow colors", () => {
    for (const value of ["0 0 $size", "0 0 calc(1px + 3px)", "0 0 -1px blue", "0 0 3..5px red", "0 0 1px, $shadow"]) {
      expect(parseShadows(value), value).toBeNull();
    }
  });

  it("does not expand a radius token or CSS-wide keyword into four separate lengths", () => {
    for (const value of ["$radius", "inherit", "initial", "10px / 20px"]) {
      expect(changeCorner({ "border-radius": value }, 1, "5px")).toEqual({});
    }
  });

  it("leaves custom fills and unsupported stop positions alone", () => {
    for (const value of [
      "$paint", "radial-gradient(circle at left, red, blue)", "radial-gradient(red, blue), linear-gradient(red, blue)",
      "linear-gradient(red, blue 120%)", "linear-gradient(red, calc(20% + 3px), blue)", "radial-gradient(red, blue 4px)",
      "linear-gradient(red, blue 5..6%)", "radial-gradient(closest-side, red, blue)",
    ]) expect(parseFillGradient(value), value).toBeNull();
  });

  it("mirrors stop positions and hard edges without changing stop colors or radial shape", () => {
    const fill = parseFillGradient("radial-gradient(circle, $ink 10%, red 30%, blue 30%, rgba(1, 2, 3, 0.5))")!;
    const reversed = reverseGradient(fill);
    expect(formatGradient(reversed)).toBe("radial-gradient(circle, rgba(1, 2, 3, 0.5) 0%, blue 70%, red 70%, $ink 90%)");
    expect(reverseGradient(reversed)).toEqual(fill);
    expect(formatGradient(parseFillGradient("radial-gradient(red, green, blue)")!)).toBe("radial-gradient(red 0%, green 50%, blue 100%)");
    expect(formatGradient(reverseGradient(parseFillGradient("linear-gradient(to left, black 25%, white)")!))).toBe("linear-gradient(270deg, white 0%, black 75%)");
  });

  it("leaves ambiguous filter lists and custom blur values alone", () => {
    for (const value of ["$filter", "blur($soft)", "blur(2rem)", "blur(2px) blur(3px)", "inherit", "blur(-1px)", "blur(1px)contrast(50%)"]) {
      expect(parseBlur(value), value).toBeNull();
    }
  });

  it("changes only blur and keeps the order of other filters", () => {
    const filter = parseBlur("drop-shadow(0 0 3px rgb(1, 2, 3)) blur(2.5px) brightness(80%)")!;
    expect(filter.value).toBe("2.5");
    expect(filter.write("8")).toBe("drop-shadow(0 0 3px rgb(1, 2, 3)) blur(8px) brightness(80%)");
    expect(filter.write("")).toBe("drop-shadow(0 0 3px rgb(1, 2, 3)) brightness(80%)");
    expect(parseBlur("contrast(2)")!.write("4")).toBe("contrast(2) blur(4px)");
    expect(parseBlur("none")!.write("3")).toBe("blur(3px)");
    expect(parseBlur("blur(1px)")!.write("0")).toBeNull();
  });
});
