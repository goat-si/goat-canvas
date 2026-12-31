import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { compile } from "tailwindcss";
import { beforeAll, describe, expect, it } from "vitest";
import { tailwindStyles } from "../../src/core/importHtml.ts";
import { CONTAINERS, FONTS, LEADING, paletteColor, RADII, SHADOWS, TEXT, toTailwind, TRACKING } from "../../src/core/tailwind.ts";

const load = (name: string) => readFile(createRequire(import.meta.url).resolve(`tailwindcss/${name}`), "utf8");
let theme = new Map<string, string>();
let build: (names: string[]) => string;
beforeAll(async () => {
  theme = new Map([...(await load("theme.css")).matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.replace(/\s+/g, " ")]));
  const css = await load("index.css");
  const tailwind = await compile("@import 'tailwindcss';", { loadStylesheet: async () => ({ path: "", base: "", content: css }) });
  build = (names) => tailwind.build(names);
});

function hexOf(oklch: string): string {
  const [l, c, h] = oklch.match(/[\d.]+%?|none/g)!.map((part) => (part === "none" ? 0 : Number.parseFloat(part)));
  const [a, b] = [c! * Math.cos((h! * Math.PI) / 180), c! * Math.sin((h! * Math.PI) / 180)];
  const [x, y, z] = [[0.3963377774, 0.2158037573], [-0.1055613458, -0.0638541728], [-0.0894841775, -1.291485548]].map(([m, n]) => (l! / 100 + m! * a + n! * b) ** 3) as [number, number, number];
  const linear = [4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z];
  return `#${linear.map((v) => Math.min(1, Math.max(0, v))).map((v) => Math.round((v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055) * 255).toString(16).padStart(2, "0")).join("")}`;
}

describe("Tailwind classes", () => {
  it("uses the scales of the installed theme", () => {
    const colors = [...theme].filter(([name, value]) => /^color-[a-z]+-\d+$/.test(name) && value.startsWith("oklch"));
    expect(colors.length).toBeGreaterThan(240);
    for (const [name, value] of colors) expect(paletteColor(name.slice(6)), name).toBe(hexOf(value));
    const rem = (value: string | undefined) => Number.parseFloat(value ?? "") * 16;
    for (const [size, name] of Object.entries(RADII)) expect(rem(theme.get(`radius-${name}`)), name).toBe(Number.parseFloat(size));
    for (const [name, [size, height]] of Object.entries(TEXT)) {
      expect(rem(theme.get(`text-${name}`)), name).toBe(size);
      const [top, bottom = 1] = theme.get(`text-${name}--line-height`)!.match(/[\d.]+/g)!.map(Number);
      expect(top! / bottom, name).toBeCloseTo(height, 4);
    }
    for (const [name, size] of Object.entries(CONTAINERS)) expect(rem(theme.get(`container-${name}`)), name).toBe(size);
    for (const [name, value] of Object.entries(LEADING)) if (name !== "none") expect(theme.get(`leading-${name}`), name).toBe(value);
    for (const [name, value] of Object.entries(TRACKING)) expect(theme.get(`tracking-${name}`), name).toBe(value);
    for (const [name, value] of Object.entries(SHADOWS)) expect(theme.get(`shadow-${name}`), name).toBe(value);
    for (const [name, value] of Object.entries(FONTS)) expect(theme.get(`font-${name}`), name).toBe(value);
  });

  const cases: [Record<string, string>, string][] = [
    [{ display: "flex", "flex-direction": "column", gap: "12px", "align-items": "center", "justify-content": "space-between" }, "flex flex-col gap-3 items-center justify-between"],
    [{ "padding-top": "8px", "padding-right": "16px", "padding-bottom": "8px", "padding-left": "16px" }, "px-4 py-2"],
    [{ "margin-left": "auto", "margin-right": "auto", "margin-top": "-8px" }, "mx-auto -mt-2"],
    [{ width: "50%", height: "100%", "max-width": "448px", "min-height": "0px" }, "w-1/2 h-full max-w-md min-h-0"],
    [{ width: "16px", height: "16px" }, "size-4"],
    [{ width: "421px" }, "w-[421px]"],
    [{ "background-color": "#2b7fff", color: "rgba(255, 255, 255, 0.8)" }, "bg-blue-500 text-white/80"],
    [{ "background-color": "#123457" }, "bg-[#123457]"],
    [{ "font-size": "14px", "line-height": "1.42857" }, "text-sm"],
    [{ "font-size": "14px", "line-height": "24px" }, "text-sm leading-6"],
    [{ "font-size": "14px" }, "text-[14px]"],
    [{ "font-weight": "650", "letter-spacing": "-0.025em", "font-family": '"SF Pro", sans-serif' }, "font-[650] tracking-tight font-[family-name:'SF_Pro',sans-serif]"],
    [{ "border-width": "1px", "border-style": "solid", "border-color": "#e5e7eb", "border-bottom": "none" }, "border border-b-0 border-gray-200"],
    [{ "border-bottom": "2px dashed #000000" }, "border-b-2 border-dashed border-black"],
    [{ "border-top": "1px solid #ffffff", "border-left": "3px solid #000000" }, "border-l-3 border-t border-l-black border-t-white"],
    [{ "border-radius": "14px 14px 0 0" }, "rounded-t-[14px]"],
    [{ "border-radius": "9999px" }, "rounded-full"],
    [{ "box-shadow": "0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)" }, "shadow-md"],
    [{ "box-shadow": "0 1px 2px rgba(21, 24, 28, 0.06)" }, "shadow-[0_1px_2px_rgba(21,24,28,0.06)]"],
    [{ display: "grid", "grid-template-columns": "repeat(3, minmax(0, 1fr))", "grid-column": "span 2 / span 2" }, "grid grid-cols-3 col-span-2"],
    [{ "grid-template-columns": "200px 1fr" }, "grid-cols-[200px_1fr]"],
    [{ position: "absolute", top: "0px", right: "0px", bottom: "0px", left: "0px", "z-index": "10" }, "absolute inset-0 z-10"],
    [{ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }, "truncate"],
    [{ fill: "none", stroke: "#0b6b45", "stroke-width": "2" }, "fill-none stroke-[#0b6b45] stroke-2"],
    [{ "background-image": "linear-gradient(to right in oklab, #ffffff, #000000)" }, "bg-linear-to-r from-white to-black"],
    [{ color: "var(--ink)", "font-size": "var(--size)", "border-width": "var(--line)", "background-color": "var(--brand)", "border-radius": "var(--round)" }, "text-(color:--ink) text-(length:--size) border-(length:--line) bg-(color:--brand) rounded-(--round)"],
    [{ rotate: "-3deg", scale: "0.95", translate: "-50% 8px", opacity: "0.5", "backdrop-filter": "blur(12px)" }, "-rotate-3 scale-95 -translate-x-1/2 translate-y-2 opacity-50 backdrop-blur-md"],
  ];

  it("writes the class a person would write, and Tailwind knows it", () => {
    for (const [styles, expected] of cases) {
      const classes = toTailwind(styles);
      expect(classes.join(" ")).toBe(expected);
      for (const name of classes) expect(build([name]), name).toContain(CSS_ESCAPE(name));
    }
  });

  it("writes only classes that exist, for every size on every property", () => {
    const sizes = ["0px", "1px", "-1px", "7px", "-16px", "1.5rem", "50%", "-50%", "33.333333%", "100%", "auto", "min-content", "max-content", "fit-content", "100vw", "100vh", "100dvh", "100svh", "calc(100% - 8px)"];
    const names = ["width", "height", "min-width", "min-height", "max-width", "max-height", "flex-basis", "gap", "row-gap", "top", "left", "margin-top", "padding-top", "text-indent", "line-height", "font-size", "border-radius", "border-width", "stroke-width", "letter-spacing"];
    const other: Record<string, string>[] = [{ opacity: "-1" }, { opacity: "0.625" }, { "font-weight": "bolder" }, { "font-weight": "lighter" }, { translate: "1px 2px 3px" }, { scale: "1 2" }, { "z-index": "-1" }, { "border-color": "inherit" }, { color: "red" }];
    for (const styles of [...names.flatMap((name) => sizes.map((size) => ({ [name]: size }))), ...other]) {
      for (const name of toTailwind(styles)) expect(build([name]).includes(CSS_ESCAPE(name)), `${JSON.stringify(styles)} as ${name}`).toBe(true);
    }
    expect(toTailwind({ top: "100vh", "flex-basis": "max-content", "min-height": "100vh" })).toEqual(["top-[100vh]", "basis-[max-content]", "min-h-screen"]);
    expect(toTailwind({ "font-weight": "bolder", opacity: "-1", translate: "1px 2px 3px" })).toEqual(["[font-weight:bolder]", "opacity-[-1]", "[translate:1px_2px_3px]"]);
  });

  it("lets a later shorthand replace earlier parts, as the canvas shows it", () => {
    expect(toTailwind({ "border-top-left-radius": "12px", "border-top-right-radius": "12px", "border-radius": "4px" })).toEqual(["rounded-sm"]);
    expect(toTailwind({ "row-gap": "4px", "column-gap": "24px", gap: "16px" })).toEqual(["gap-4"]);
    expect(toTailwind({ gap: "16px", "row-gap": "4px" })).toEqual(["gap-4", "gap-y-1"]);
  });

  it("settles conflicting classes as Tailwind's style sheet does", async () => {
    const css = await load("index.css");
    const conflicts: [string, string, string][] = [
      ["hidden", "flex", "display"], ["block", "grid", "display"], ["border-2", "border", "border-width"], ["text-white", "text-red-500", "color"], ["p-4", "p-10", "padding-top"], ["bg-blue-500", "bg-blue-50", "background-color"],
      ["items-center", "items-start", "align-items"], ["w-full", "w-4", "width"], ["rounded-lg", "rounded-2xl", "border-radius"], ["font-bold", "font-medium", "font-weight"], ["absolute", "relative", "position"], ["z-10", "z-9", "z-index"], ["size-4", "w-6", "width"], ["text-sm", "text-[13px]", "font-size"],
    ];
    for (const [a, b, property] of conflicts) {
      const fresh = await compile("@import 'tailwindcss';", { loadStylesheet: async () => ({ path: "", base: "", content: css }) });
      const sheet = fresh.build([a, b]);
      const [atA, atB] = [a, b].map((name) => sheet.indexOf(`.${CSS_ESCAPE(name)} {`));
      expect(Math.min(atA!, atB!), a).toBeGreaterThan(0);
      const winner = tailwindStyles(atA! > atB! ? a : b).styles[property];
      for (const both of [`${a} ${b}`, `${b} ${a}`]) expect(tailwindStyles(both).styles[property], both).toBe(winner);
    }
  });

  it("reads its own classes back to the same classes", () => {
    for (const [styles, expected] of cases) {
      if (/var\(/.test(JSON.stringify(styles))) continue;
      const { styles: back, unknown } = tailwindStyles(expected);
      expect(unknown, expected).toEqual([]);
      expect(toTailwind(back).sort().join(" "), expected).toBe(expected.split(" ").sort().join(" "));
    }
  });
});

const CSS_ESCAPE = (name: string) => name.replace(/[^\w-]/g, (char) => `\\${char}`);
