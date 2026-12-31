import { describe, expect, it } from "vitest";
import { createToken, deleteToken, listStudioTokens, renameToken, tokenUsage, updateToken, validateTokenMap } from "../../src/core/tokenStudio.ts";
import { sampleDoc } from "../helpers.ts";

describe("token studio", () => {
  it("keeps legacy names while creating explicit namespaces", () => {
    const legacy = { brand: "#0b6b45", space: "8px" };
    expect(listStudioTokens(legacy).map((token) => [token.name, token.kind])).toEqual([["brand", "Color"], ["space", "Spacing"]]);
    const next = createToken(legacy, { name: "surface", kind: "Color", value: "$brand" });
    expect(next).toMatchObject({ "color-surface": "$brand", brand: "#0b6b45" });
    expect(() => createToken(next, { name: "surface", kind: "Color", value: "#fff" })).toThrow(/already exists/);
  });

  it("rejects missing, cyclic, unsafe, and duplicate edits", () => {
    expect(validateTokenMap({ a: "$missing" })).toMatch(/missing/);
    expect(validateTokenMap({ a: "$b", b: "$a" })).toMatch(/cyclic/);
    expect(() => createToken({}, { name: "bad;name", kind: "Color", value: "#fff" })).toThrow(/name/);
    expect(() => createToken({}, { name: "safe", kind: "Color", value: "</style><script>" })).toThrow(/safe CSS/);
    expect(() => updateToken({ safe: "$missing" }, "safe", { value: "#fff" })).not.toThrow();
  });

  it("renames exact aliases through layers and drawn attributes, and protects in-use deletion", () => {
    const base = { "color-brand": "#0b6b45", "color-ink": "$color-brand" };
    const doc = sampleDoc();
    const nodes = { ...doc.nodes, title: { ...doc.nodes.title!, styles: { color: "$color-brand" }, attrs: { fill: "$color-brand", "data-note": "$color-branding" } } };
    expect(tokenUsage(nodes, base)).toEqual(new Set(["color-brand"]));
    const renamed = renameToken(base, nodes, "color-brand", { name: "accent", kind: "Color" });
    expect(renamed.tokens).toEqual({ "color-accent": "#0b6b45", "color-ink": "$color-accent" });
    expect(renamed.nodes?.title?.styles.color).toBe("$color-accent");
    expect(renamed.nodes?.title?.attrs.fill).toBe("$color-accent");
    expect(renamed.nodes?.title?.attrs["data-note"]).toBe("$color-branding");
    expect(() => deleteToken(renamed.tokens!, renamed.nodes!, "color-accent")).toThrow(/in use/);
    expect(() => deleteToken(renamed.tokens!, {}, "color-accent")).toThrow(/in use/);
    const clean = deleteToken({ "color-accent": "#0b6b45" }, {}, "color-accent");
    expect(clean).toEqual({});
  });
});

it("preserves literal text and attributes and changes only the referenced records", () => {
  const { nodes } = sampleDoc();
  const before = { ...nodes, title: { ...nodes.title!, attrs: { title: "$brand", "data-label": "$brand" }, styles: {
    "font-family": '"$brand", sans-serif', color: "$brand", "background-image": "linear-gradient($brand-more, $brand)",
  } } };
  const after = renameToken({ brand: "#ffffff", "brand-more": "#ccc", "font-mono": '"$brand"' }, before, "brand", { name: "ink", kind: "Color" });
  expect(after.nodes?.title?.attrs).toEqual(before.title.attrs);
  expect(after.nodes?.title?.styles).toEqual({ ...before.title.styles, color: "$color-ink", "background-image": "linear-gradient($brand-more, $color-ink)" });
  expect(after.nodes?.row).toBe(nodes.row);
  expect(after.tokens?.["font-mono"]).toBe('"$brand"');
  expect(validateTokenMap({ "font-mono": '"$missing"' })).toBeNull();
});
