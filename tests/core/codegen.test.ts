import { compile } from "tailwindcss";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transformWithOxc } from "vite";
import { describe, expect, it } from "vitest";
import { exportInlineHtml, exportReactTailwind } from "../../src/core/codegen.ts";
import { type CleanNode, sanitizeInput } from "../../src/core/sanitizer.ts";
import { createDemoDoc } from "../../src/core/seed.ts";
import type { CanvasDoc } from "../../src/core/types.ts";
import { apply, sampleDoc } from "../helpers.ts";

const demo = createDemoDoc();

describe("code export", () => {
  it("writes React that compiles, with classes that Tailwind knows", async () => {
    const css = await readFile(createRequire(import.meta.url).resolve("tailwindcss/index.css"), "utf8");
    const tailwind = await compile("@import 'tailwindcss';", { loadStylesheet: async () => ({ path: "", base: "", content: css }) });
    const seen = new Set<string>();
    let size = tailwind.build([]).length;
    for (const id of Object.keys(demo.frames)) {
      const code = exportReactTailwind(demo, id);
      await transformWithOxc(code, "Export.tsx");
      for (const [, plain, quoted] of code.matchAll(/className=(?:"([^"]*)"|\{("(?:[^"\\]|\\.)*")\})/g)) {
        for (const name of (plain ?? (JSON.parse(quoted!) as string)).split(" ")) {
          if (seen.has(name)) continue;
          seen.add(name);
          const next = tailwind.build([name]).length;
          expect(next, `Tailwind does not know ${name}`).toBeGreaterThan(size);
          size = next;
        }
      }
    }
    expect(seen.size).toBeGreaterThan(80);
  });

  it("names the component, keeps hidden layers out and escapes text", () => {
    const doc = apply(sampleDoc(), [{ op: "update_text", nodeId: "a", text: 'Save {now} <b> & "go"' }, { op: "toggle", nodeId: "b", hidden: true }]);
    const react = exportReactTailwind(doc, "row");
    expect(react).toContain("export function Row()");
    expect(react).toContain('className="flex gap-2');
    expect(react).toContain('{"Save {now} <b> & \\"go\\""}');
    expect(react).not.toContain("Second");
    const html = exportInlineHtml(doc, "row");
    expect(html).toContain('Save {now} &lt;b&gt; &amp; "go"');
    expect(html).not.toContain("Second");
  });

  it("writes HTML that reads back as the same tree", () => {
    const shape = (nodes: CleanNode[]): unknown => nodes.map((node) => ({ tag: node.tag, text: node.text, children: shape(node.children) }));
    const source = (doc: CanvasDoc, id: string): unknown => {
      const node = doc.nodes[id]!;
      return { tag: node.tag, text: node.text, children: node.children.map((child) => source(doc, child)) };
    };
    for (const id of Object.keys(demo.frames)) {
      const dropped: string[] = [];
      const back = sanitizeInput({ html: exportInlineHtml(demo, id) }, dropped);
      expect(shape(back)).toEqual([source(demo, id)]);
      expect(dropped.filter((line) => !/style (font|list-style) /.test(line))).toEqual([]);
    }
  });
});
