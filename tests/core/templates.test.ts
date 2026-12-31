import { describe, expect, it } from "vitest";
import { applyLayerPatches } from "../../src/core/patch.ts";
import { sanitizeInput } from "../../src/core/sanitizer.ts";
import { createDoc } from "../../src/core/pages.ts";
import type { CleanNode } from "../../src/core/sanitizer.ts";
import { TEMPLATES, templateRoot } from "../../src/core/templates.ts";
import type { LayerTreeInput } from "../../src/core/types.ts";

const flatten = (nodes: readonly CleanNode[]): CleanNode[] => nodes.flatMap((node) => [node, ...flatten(node.children)]);
const inputLayers = (node: LayerTreeInput): LayerTreeInput[] => [
  node,
  ...(node.children ?? []).flatMap((child) => ("html" in child ? [] : inputLayers(child))),
];

function textLayers(node: LayerTreeInput): LayerTreeInput[] {
  return inputLayers(node).filter((layer) => typeof layer.text === "string");
}

describe("original editor templates", () => {
  it("exports the six requested templates with stable geometry and localized names", () => {
    expect(TEMPLATES).toHaveLength(6);
    expect(TEMPLATES.map((template) => template.id)).toEqual([
      "saas-hero",
      "linear-pricing",
      "mobile-onboarding",
      "dashboard-kpi",
      "korean-notice",
      "og-social",
    ]);
    expect(TEMPLATES.map(({ width, height }) => [width, height])).toEqual([
      [1440, 900],
      [1440, 900],
      [390, 844],
      [1440, 900],
      [1080, 1350],
      [1200, 630],
    ]);
    for (const template of TEMPLATES) {
      expect(template.name.en).toEqual(expect.any(String));
      expect(template.name.ko).toEqual(expect.any(String));
      expect(template.name.en.length).toBeGreaterThan(4);
      expect(template.name.ko.length).toBeGreaterThan(1);
      expect(templateRoot(template.id, "en").name).toBe(template.name.en);
      expect(templateRoot(template.id, "ko").name).toBe(template.name.ko);
    }
  });

  it("inserts every locale through the real sanitizer without dropping content", () => {
    let doc = createDoc();
    for (const template of TEMPLATES) {
      for (const locale of ["en", "ko", "en", "ko"] as const) {
        const root = templateRoot(template.id, locale);
        const result = applyLayerPatches(doc, [{ op: "insert", parentId: "page-1", node: root }]);
        expect(result.dropped, `${template.id} ${locale}`).toEqual([]);
        doc = result.doc;
        const [id] = result.created;
        const frame = doc.frames[id!];
        expect(frame, `${template.id} ${locale}`).toMatchObject({ width: template.width, height: template.height });
        expect(doc.nodes[id!]?.children.length).toBeGreaterThan(0);
      }
    }
    expect(Object.keys(doc.frames)).toHaveLength(24);
  });

  it("keeps the inputs deeply immutable and free from external resources", () => {
    for (const template of TEMPLATES) {
      for (const locale of ["en", "ko"] as const) {
        const root = templateRoot(template.id, locale);
        expect(Object.isFrozen(root)).toBe(true);
        expect(JSON.stringify(root)).not.toMatch(/(?:https?:\/\/|url\s*\()/i);
        for (const layer of inputLayers(root)) {
          expect(Object.isFrozen(layer)).toBe(true);
          if (layer.styles) expect(Object.isFrozen(layer.styles)).toBe(true);
          if (layer.attrs) expect(Object.isFrozen(layer.attrs)).toBe(true);
        }
      }
    }
  });

  it("provides editable text layers with readable minimum typography", () => {
    for (const template of TEMPLATES) {
      for (const locale of ["en", "ko"] as const) {
        const root = templateRoot(template.id, locale);
        const dropped: string[] = [];
        const clean = flatten(sanitizeInput(root, dropped));
        expect(dropped, `${template.id} ${locale}`).toEqual([]);
        expect(clean.filter((layer) => layer.text && layer.text.trim()).length).toBeGreaterThan(5);
        expect(textLayers(root).length).toBeGreaterThan(5);
        expect(JSON.stringify(clean)).not.toMatch(/(?:https?:\/\/|url\s*\()/i);
        for (const layer of clean) {
          if (layer.text?.trim()) {
            const fontSize = Number.parseFloat(layer.styles["font-size"] ?? clean[0]?.styles["font-size"] ?? "16");
            expect(fontSize, `${template.id} ${locale} ${layer.name}`).toBeGreaterThanOrEqual(12);
          }
        }
      }
    }
  });

  it("includes the required Korean font stack and keep-all wrapping", () => {
    for (const template of TEMPLATES) {
      for (const locale of ["en", "ko"] as const) {
        const root = templateRoot(template.id, locale);
        expect(root.styles?.["font-family"]).toContain("Pretendard");
        expect(root.styles?.["font-family"]).toContain("Apple SD Gothic Neo");
        expect(root.styles?.["font-family"]).toContain("Noto Sans KR");
        expect(root.styles?.["word-break"]).toBe("keep-all");
      }
    }
  });

  it("rejects unknown ids and locales clearly", () => {
    expect(() => templateRoot("missing-template", "en")).toThrow(/Unknown template/);
    expect(() => templateRoot("saas-hero", "ja" as never)).toThrow(/Unsupported template locale/);
  });
});
