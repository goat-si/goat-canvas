import { describe, expect, it } from "vitest";
import { changeCorner, formatGradient, formatShadows, parseGradient, parseShadows, readCorners, writeCorners } from "../../src/panels/paint.ts";

describe("gradients", () => {
  it("reads angles, sides and stops, and works out the places CSS leaves open", () => {
    expect(parseGradient("linear-gradient(to right, rgba(0, 0, 0, 0.5), red 20%, blue, #fff)")).toEqual({ angle: 90, stops: [
      { color: "rgba(0, 0, 0, 0.5)", at: 0 }, { color: "red", at: 20 }, { color: "blue", at: 60 }, { color: "#fff", at: 100 },
    ] });
    expect(parseGradient("linear-gradient(red, blue)")?.angle).toBe(180);
    expect(parseGradient("linear-gradient(-90deg, red, blue)")?.angle).toBe(270);
  });
  it("leaves alone what it could not write back the same way", () => {
    for (const value of ["", "none", "radial-gradient(red, blue)", "linear-gradient(to top left, red, blue)", "linear-gradient(red 10px, blue)", "linear-gradient(red 0% 50%, blue)", "linear-gradient(red, 30%, blue)", "linear-gradient(red, blue), linear-gradient(red, blue)", "linear-gradient(0.5turn, red, blue)", "linear-gradient(red 50%, blue 20%)"]) expect(parseGradient(value), value).toBeNull();
  });
  it("writes stops in order", () => {
    const text = formatGradient({ angle: 45, stops: [{ color: "blue", at: 80 }, { color: "red", at: 10 }] });
    expect(text).toBe("linear-gradient(45deg, red 10%, blue 80%)");
    expect(formatGradient(parseGradient(text)!)).toBe(text);
  });
});

describe("shadows", () => {
  it("reads several layers and writes them back", () => {
    const text = "0 1px 2px rgba(0, 0, 0, 0.08), inset 0 -2px 0 3px #fff";
    const layers = parseShadows(text)!;
    expect(layers).toEqual([{ x: 0, y: 1, blur: 2, spread: 0, color: "rgba(0, 0, 0, 0.08)", inset: false }, { x: 0, y: -2, blur: 0, spread: 3, color: "#fff", inset: true }]);
    expect(formatShadows(layers)).toBe(text);
    expect(parseShadows("none")).toEqual([]);
    expect(formatShadows([])).toBe("");
  });
  it("gives null for units it does not edit", () => {
    for (const value of ["0 1rem 2px red", "1px red", "0 0 calc(1px + 2px) red"]) expect(parseShadows(value), value).toBeNull();
  });
});

describe("corners", () => {
  it("reads the short form, and longer names win over it", () => {
    expect(readCorners({ "border-radius": "14px 14px 0 0" })).toEqual(["14px", "14px", "0", "0"]);
    expect(readCorners({ "border-radius": "8px 4px" })).toEqual(["8px", "4px", "8px", "4px"]);
    expect(readCorners({ "border-radius": "8px", "border-top-right-radius": "2px" })).toEqual(["8px", "2px", "8px", "8px"]);
    expect(readCorners({})).toEqual(["", "", "", ""]);
    expect(readCorners({ "border-radius": "10px / 20px" })).toBeNull();
  });
  it("changes one corner of each layer and keeps its others", () => {
    expect(changeCorner({ "border-radius": "8px" }, 0, "4px")["border-radius"]).toBe("4px 8px 8px 8px");
    expect(changeCorner({ "border-radius": "16px 2px" }, 0, "4px")["border-radius"]).toBe("4px 2px 16px 2px");
    expect(changeCorner({ "border-radius": "10px / 20px" }, 0, "4px")).toEqual({});
  });
  it("writes one short form and clears the longer names", () => {
    expect(writeCorners(["8px", "8px", "8px", "8px"])).toEqual({ "border-radius": "8px", "border-top-left-radius": null, "border-top-right-radius": null, "border-bottom-right-radius": null, "border-bottom-left-radius": null });
    expect(Object.keys(writeCorners(["8px", "8px", "8px", "8px"])).at(-1), "the short form is written last").toBe("border-radius");
    expect(writeCorners(["8px", "", "0px", "4px"])["border-radius"]).toBe("8px 0px 0px 4px");
    expect(writeCorners(["", "", "", ""])["border-radius"]).toBeNull();
  });
});
