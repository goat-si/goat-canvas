import { describe, expect, it } from "vitest";
import { contrast, contrastForNode, contrastRatio } from "../../src/core/contrast.ts";
import { sampleDoc } from "../helpers.ts";

describe("token contrast", () => {
  it("computes WCAG ratios and composited alpha", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#000000", "#ffffff")).toMatchObject({ ratio: 21, normalAA: true, normalAAA: true, largeAA: true, largeAAA: true, certainty: "certain" });
    expect(contrast("rgba(0, 0, 0, 0.5)", "#ffffff").ratio).toBeCloseTo(3.95, 2);
  });

  it("declines false certainty for gradients and images", () => {
    expect(contrast("#000", "linear-gradient(#fff, #000)")).toMatchObject({ ratio: null, certainty: "unknown", normalAA: null });
    const doc = sampleDoc();
    const withGradient = { ...doc, nodes: { ...doc.nodes, title: { ...doc.nodes.title!, styles: { color: "#000", "background-image": "linear-gradient(#fff,#000)" } } } };
    expect(contrastForNode(withGradient, "title").certainty).toBe("unknown");
  });
});
