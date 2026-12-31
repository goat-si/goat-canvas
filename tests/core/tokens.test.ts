import { describe, expect, it } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { resolveStyleTokens, resolveTokenValue, sanitizeTokens, styleTokensToVars, tokensToCss, usedTokens } from "../../src/core/tokens.ts";
import { sampleDoc } from "../helpers.ts";

const tokens = { brand: "#0b6b45", accent: "$brand", "space-4": "16px", card: "0 1px 2px rgba(0, 0, 0, 0.1)", hero: "linear-gradient(90deg, $brand 0%, $accent 100%)" };

describe("tokens", () => {
  it("resolves references, also through other tokens and inside longer values", () => {
    expect(resolveStyleTokens({ color: "$accent", padding: "$space-4 8px", "background-image": "$hero", display: "flex" }, tokens)).toEqual({
      color: "#0b6b45", padding: "16px 8px", "background-image": "linear-gradient(90deg, #0b6b45 0%, #0b6b45 100%)", display: "flex",
    });
    const plain = { color: "red" };
    expect(resolveStyleTokens(plain, tokens)).toBe(plain);
    expect(resolveTokenValue('"$brand"', tokens)).toBe('"$brand"');
  });

  it("leaves out what is unknown, circular, growing without end or unsafe", () => {
    const loop = { a: "$b", b: "$a", self: "$self" };
    expect(resolveStyleTokens({ color: "$a", fill: "$self", width: "$missing", height: "$constructor", top: "1px" }, loop)).toEqual({ top: "1px" });
    const chain: Record<string, string> = { t0: "1px 1px 1px 1px" };
    for (let i = 1; i < 60; i += 1) chain[`t${i}`] = `$t${i - 1} $t${i - 1}`;
    expect(resolveTokenValue("$t59", chain)).toBeNull();
    const long = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`v${i}`, `$v${i + 1}`]));
    expect(resolveTokenValue("$v0", long)).toBeNull();
    for (const bad of ["red;} body{display:none", "url(https://evil.example/x)", "</style><script>", "expression(1)"]) {
      expect(resolveTokenValue("$x", { x: bad }), bad).toBeNull();
      expect(tokensToCss({ x: bad }), bad).toBe("");
    }
  }, 1000);

  it("checks token input and names what it removes", () => {
    const dropped: string[] = [];
    expect(sanitizeTokens({ "--brand": "#fff", gap: 8, link: "var(--brand)", "a b": "1", __proto__x: "1", bad: "url(https://evil.example)", none: null }, dropped)).toEqual({ brand: "#fff", gap: "8", link: "$brand" });
    expect(dropped).toHaveLength(4);
    expect(sanitizeTokens(null)).toEqual({});
    expect(sanitizeTokens(["x"])).toEqual({});
  });

  it("writes custom properties and the styles that use them", () => {
    expect(tokensToCss({ brand: "#0b6b45", accent: "$brand", lost: "$missing" })).toBe(":root {\n  --brand: #0b6b45;\n  --accent: var(--brand);\n}");
    expect(tokensToCss(undefined)).toBe("");
    expect(styleTokensToVars({ color: "$accent", width: "$missing" }, tokens)).toEqual({ color: "var(--accent)" });
    expect(usedTokens(["$hero", "$missing"], tokens)).toEqual(["hero", "brand", "accent"]);
  });

  it("stores references in a document and keeps the tokens through edits", () => {
    const { doc, dropped } = applyLayerPatches({ ...sampleDoc(), tokens }, [{ op: "update_style", nodeId: "title", styles: { color: "$brand", "padding-top": "$space-4" } }]);
    expect(dropped).toEqual([]);
    expect(doc.nodes.title!.styles).toMatchObject({ color: "$brand", "padding-top": "$space-4" });
    expect(doc.tokens).toBe(tokens);
  });
});
