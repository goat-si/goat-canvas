import { describe, expect, it } from "vitest";
import { importHtml, tailwindStyles } from "../../src/core/importHtml.ts";
import { applyLayerPatches } from "../../src/core/patch.ts";
import type { LayerTreeInput } from "../../src/core/types.ts";
import { sampleDoc, treeProblems } from "../helpers.ts";

const kids = (node: LayerTreeInput | null) => (node?.children ?? []) as LayerTreeInput[];
const flat = (node: LayerTreeInput): LayerTreeInput[] => [node, ...kids(node).flatMap(flat)];

describe("importHtml", () => {
  it("turns a Tailwind card into layers that the patch engine takes as they are", () => {
    const { root, nodes, dropped } = importHtml(`
      <div class="flex flex-col gap-4 p-6 px-8 w-96 rounded-2xl bg-white border border-gray-200 shadow-md">
        <h2 class="text-xl font-semibold tracking-tight text-gray-900">Team</h2>
        <p class="text-sm text-gray-500">For one product
          and its people.</p>
        <button class="h-10 rounded-lg bg-blue-600/90 text-white font-medium">Choose</button>
      </div>`);
    expect(dropped).toEqual([]);
    expect(nodes).toHaveLength(1);
    expect(root).toMatchObject({ tag: "div", name: "Stack" });
    expect(root!.styles).toEqual({
      display: "flex", "flex-direction": "column", gap: "16px", width: "384px", "padding-top": "24px", "padding-bottom": "24px", "padding-left": "32px", "padding-right": "32px",
      "border-radius": "16px", "background-color": "#ffffff", "border-width": "1px", "border-style": "solid", "border-color": "#e5e7eb",
      "box-shadow": "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)",
    });
    const [title, body, button] = kids(root);
    expect(title).toMatchObject({ tag: "h2", text: "Team", styles: { "font-size": "20px", "line-height": "1.4", "font-weight": "600", "letter-spacing": "-0.025em", color: "#101828" } });
    expect(body!.text).toBe("For one product and its people.");
    expect(button!.styles).toMatchObject({ height: "40px", "background-color": "rgba(21, 93, 252, 0.9)", color: "#ffffff" });
    const { doc } = applyLayerPatches(sampleDoc(), [{ op: "insert", parentId: "side", node: root! }]);
    expect(treeProblems(doc)).toEqual([]);
  });

  it("removes everything active or external and names it", () => {
    const { root, nodes, dropped } = importHtml(`<!doctype html><html><head><title>t</title><script>alert(1)</script><link rel="stylesheet" href="https://evil.example/a.css"></head>
      <body class="bg-[url(https://evil.example/b.png)] [background-image:url(https://evil.example/c.png)] p-4" onload="alert(2)">
        <iframe src="https://evil.example"></iframe><a href="java&#10;script:alert(3)">a</a><a href="https://evil.example/d">b</a><a href="#top">c</a>
        <img src="https://evil.example/e.gif" srcset="https://evil.example/f 2x" onerror="alert(4)" alt="x">
        <div class="[position:fixed] fixed content-['x'] bg-[image-set('https://evil.example/g'_1x)]" style="background:url(//evil.example/h);--x:url(https://evil.example/i);mask-image:var(--x);color:red">d</div>
        <svg viewBox="0 0 8 8"><script>alert(5)</script><use href="https://evil.example/j#a"/><path d="M0 0h8" fill="var(--x)"/></svg>
      </body></html>`);
    expect(JSON.stringify([root, nodes])).not.toMatch(/evil|alert|javascript|onload|onerror|fixed/i);
    const report = dropped.join("\n");
    for (const part of ["<script>", "<iframe>", "<link>", "onload", "onerror", "attribute src", "attribute srcset", "unsafe link", "external link", "external url()", "image-set()", "leaves the artboard", "content-['x']"]) expect(report).toContain(part);
    expect(root).toMatchObject({ name: "Page", styles: { "padding-top": "16px" } });
    const layers = flat(root!);
    expect(layers.filter((node) => node.tag === "a").map((node) => node.attrs?.href)).toEqual([undefined, undefined, "#top"]);
    expect(layers.find((node) => node.text === "d")!.styles).toEqual({ color: "red" });
    for (const link of ["h&#xFFFE;ttps://evil.example/x", "ht&#9;tps://evil.example/x", " HTTPS://evil.example/x"]) {
      const { root: only, dropped: lines } = importHtml(`<a href="${link}">x</a>`);
      expect(only!.attrs, link).toEqual({});
      expect(lines, link).toHaveLength(1);
    }
    expect(importHtml('<a href="https://example.com/a">x</a>', { keepLinks: true }).root!.attrs).toEqual({ href: "https://example.com/a" });
  });

  it("lets inline styles win over classes and narrow classes over broad ones, whatever the order", () => {
    const styles = (html: string) => importHtml(html).root!.styles;
    expect(styles('<div class="px-2 p-4" style="padding:16px;padding-top:8px;padding:0"></div>')).toEqual({ "padding-top": "0", "padding-right": "0", "padding-bottom": "0", "padding-left": "0" });
    expect(styles('<div class="pt-1 px-2 p-4"></div>')).toEqual({ "padding-top": "4px", "padding-right": "8px", "padding-bottom": "16px", "padding-left": "8px" });
    expect(styles('<div class="border-b border-red-500"></div>')).toEqual({ "border-bottom": "1px solid #fb2c36" });
    expect(styles('<div class="border-b-4 border-x" style="border: none"></div>')).toEqual({});
    expect(styles('<div class="w-[calc(1px] p-2" style="color:red"></div>')).toMatchObject({ color: "red", "padding-top": "8px" });
    expect(styles('<p class="leading-6 text-sm">x</p>')).toEqual({ "font-size": "14px", "line-height": "24px" });
    expect(styles('<p class="!p-1 p-4">x</p>')).toMatchObject({ "padding-top": "4px" });
  });

  it("applies width prefixes only for a known artboard width and reports the other variants once", () => {
    const html = '<div class="flex-col md:flex-row lg:gap-8 hover:bg-red-500"><p class="hover:bg-red-500">x</p></div>';
    const narrow = importHtml(html);
    expect(narrow.root!.styles).toEqual({ "flex-direction": "column" });
    expect(narrow.dropped).toEqual(["class md:flex-row: not supported", "class lg:gap-8: not supported", "class hover:bg-red-500: not supported"]);
    const wide = importHtml(html, { width: 800 });
    expect(wide.root!.styles).toEqual({ "flex-direction": "row" });
    expect(tailwindStyles("text-sm leading-tight md:text-5xl", { width: 800 }).styles).toEqual({ "font-size": "48px", "line-height": "1.25" });
    expect(wide.dropped).toEqual(["class hover:bg-red-500: not supported"]);
  });

  it("gives space and divide classes to the children", () => {
    const { root } = importHtml('<ul class="space-y-3 divide-y divide-gray-200"><li>a</li><li class="mb-1">b</li><li>c</li></ul>');
    const line = { "border-bottom": "1px solid #e5e7eb" };
    expect(kids(root).map((node) => node.styles)).toEqual([{ "margin-bottom": "12px", ...line }, { "margin-bottom": "4px", ...line }, {}]);
  });

  it("composes gradients, rings and shifts, and sizes the screen as the artboard", () => {
    expect(tailwindStyles("bg-linear-to-br from-white via-[#eee] to-black/50").styles).toEqual({ "background-image": "linear-gradient(to bottom right in oklab, #ffffff, #eee, rgba(0, 0, 0, 0.5))" });
    expect(tailwindStyles("shadow-xs ring-1 ring-black/5").styles).toEqual({ "box-shadow": "0 0 0 1px rgba(0, 0, 0, 0.05), 0 1px 2px 0 rgb(0 0 0 / 0.05)" });
    expect(tailwindStyles("shadow").styles["box-shadow"]).toMatch(/^0 1px 3px/);
    expect(tailwindStyles("-translate-x-1/2 min-h-screen grid-cols-[1fr_2fr] text-lg/7 -mt-px").styles).toEqual({
      translate: "-50% 0px", "min-height": "100%", "grid-template-columns": "1fr 2fr", "font-size": "18px", "line-height": "28px", "margin-top": "-1px",
    });
    expect(tailwindStyles("constructor toString __proto__ p- -flex w-1/0 text-nope [x]").unknown).toHaveLength(8);
  });

  it("writes calculations the way CSS needs them", () => {
    const width = (name: string) => tailwindStyles(name).styles.width;
    expect(width("w-[calc(100%-20px)]")).toBe("calc(100% - 20px)");
    expect(width("w-[calc(100%-var(--a-b)*2)]")).toBe("calc(100% - var(--a-b) * 2)");
    expect(tailwindStyles("rounded-b-none rounded-l-md").styles).toEqual({ "border-top-left-radius": "6px", "border-bottom-right-radius": "0px", "border-bottom-left-radius": "0px" });
    expect(width("w-[calc(100%-var(--zz,calc(10px+5px)))]")).toBe("calc(100% - calc(10px + 5px))");
    expect(width("w-[min(100%,calc((1rem+-2px)/3))]")).toBe("min(100%,calc((1rem + -2px) / 3))");
    expect(tailwindStyles("shadow-[0_1px_2px_-1px_#000] tabular-nums slashed-zero").styles).toEqual({ "box-shadow": "0 1px 2px -1px #000", "font-variant-numeric": "slashed-zero tabular-nums" });
  });

  it("links variables to the tokens of the document and fills in those the code defines", () => {
    const tokens = { brand: "#0b6b45", line: "2px", hero: "linear-gradient(90deg, #ffffff, #000000)" };
    const read = (html: string) => importHtml(html, { tokens });
    expect(read('<div class="bg-brand text-(--brand) p-[var(--pad,6px)]"></div>').root!.styles).toMatchObject({ "background-color": "$brand", color: "$brand", "padding-top": "6px" });
    expect(read('<div style="background:var(--hero);border:var(--line) solid var(--brand)"></div>').root!.styles).toEqual({ "background-image": "$hero", "border-width": "$line", "border-style": "solid", "border-color": "$brand" });
    expect(read('<div style="--brand:#ff0000;--own:$brand"><p style="color:var(--brand)">x</p></div>').root!.children![0]).toMatchObject({ styles: { color: "#ff0000" } });
    expect(read('<div class="[--brand:#0b6b45] bg-(--brand)"></div>')).toMatchObject({ root: { styles: { "background-color": "$brand" } }, dropped: [] });
    expect(read('<p class="[--a:var(--b)] [--b:var(--c)] text-(--a) bg-(--x)" style="--c:#123456;--x:var(--y);--y:var(--x)">x</p>').root!.styles).toEqual({ color: "#123456" });
    const lost = importHtml('<p style="color:var(--nope)">x</p>');
    expect(lost.root!.styles).toEqual({});
    expect(lost.dropped.join()).toContain("function var()");
  });

  it("keeps text, drawings and names", () => {
    const { root } = importHtml(`<section aria-label="Intro">
      <p>Read <a href="#d">docs</a>
        <b>now</b></p>
      <pre>a
  b</pre>
      <svg class="w-6 h-6 text-blue-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" d="M5 13l4 4L19 7"/></svg>
      <div hidden>later</div></section>`);
    expect(root!.name).toBe("Intro");
    const [text, code, icon, hidden] = kids(root);
    expect(kids(text!).map((node) => node.text)).toEqual(["Read ", "docs", " ", "now"]);
    expect(code!.text).toBe("a\n  b");
    expect(icon).toMatchObject({ styles: { width: "24px", height: "24px", color: "#2b7fff" }, attrs: { viewBox: "0 0 24 24", "stroke-width": "2" } });
    expect(hidden!.hidden).toBe(true);
  });

  it("wraps several top elements, and copes with nothing, too much and nonsense", () => {
    const { root, nodes } = importHtml("<p>a</p><p>b</p>");
    expect(nodes.map((node) => node.text)).toEqual(["a", "b"]);
    expect(root).toMatchObject({ tag: "div", name: "Imported" });
    expect(importHtml("  ")).toEqual({ root: null, nodes: [], dropped: [] });
    expect(importHtml("x".repeat(2_000_001))).toMatchObject({ root: null, nodes: [] });
    expect(importHtml(null as unknown as string).root).toBeNull();
    expect(importHtml('<foo$bar class="p-1">x</foo$bar><p>y</p>').nodes.map((node) => [node.tag, node.text])).toEqual([["div", "x"], ["p", "y"]]);
    const many = importHtml('<i class="p-4 text-sm bg-[var(--a,var(--a,var(--a)))]">x</i>'.repeat(20_000));
    expect(many.dropped.join()).toContain("too many layers");
    importHtml(`<p class="${"p-[".repeat(50_000)}">x</p>`);
    importHtml(`<p style="color:${"var(--a,".repeat(400)}">x</p>`);
    for (const name of ["background", "border", "color"]) {
      expect(importHtml(`<p style="${name}:$x ${"url(".repeat(100_000)}">x</p>`).dropped.join()).toContain("too long");
      importHtml(`<p style="${`${name}:${"1".repeat(3990)}x!;`.repeat(200)}">x</p>`);
    }
    const chain = Array.from({ length: 50_000 }, (_, i) => `--v${i}:var(--v${i + 1})`).join(";");
    expect(importHtml(`<p style="${chain}">x</p>`).dropped.join()).toContain("more than 1000");
  }, 4000);
});
