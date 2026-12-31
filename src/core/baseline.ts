import type { LayerNode } from "./types.ts";

export const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** What an artboard starts from. Text styles that a layer inherits when nothing sets them. */
export const ROOT_STYLES: Readonly<Record<string, string>> = {
  "font-family": SANS, "font-size": "16px", "font-weight": "400", "line-height": "1.5", color: "#000000", "text-align": "left",
};

export const INHERITED = [
  "color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-transform",
  "white-space", "word-break", "direction",
];

/**
 * The base style of every artboard. It matches the reset that Tailwind ships, so that exported code looks like the canvas.
 */
export const BASELINE_CSS = `
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0;border:0 solid}
h1,h2,h3,h4,h5,h6{font-size:inherit;font-weight:inherit}
a{color:inherit;text-decoration:inherit}
b,strong{font-weight:bolder}
small{font-size:80%}
code,kbd,pre{font-family:${MONO};font-size:1em}
ol,ul{list-style:none}
table{text-indent:0;border-color:inherit;border-collapse:collapse}
img,svg{display:block;vertical-align:middle}
img{max-width:100%;height:auto}
button,input,textarea{font:inherit;letter-spacing:inherit;color:inherit;border-radius:0;background-color:transparent;opacity:1}
button{text-align:center}
textarea{resize:vertical}
input,textarea{outline:0}
`;

const HEADING = { margin: "0", "font-size": "inherit", "font-weight": "inherit" };
const FIELD = { font: "inherit", "letter-spacing": "inherit", color: "inherit", margin: "0", padding: "0", border: "0 solid", "border-radius": "0", "background-color": "transparent" };
const BY_TAG: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  h1: HEADING, h2: HEADING, h3: HEADING, h4: HEADING, h5: HEADING, h6: HEADING,
  p: { margin: "0" }, blockquote: { margin: "0" }, figure: { margin: "0" }, dl: { margin: "0" }, dd: { margin: "0" }, pre: { margin: "0", "font-family": MONO, "font-size": "1em" },
  code: { "font-family": MONO, "font-size": "1em" }, kbd: { "font-family": MONO, "font-size": "1em" }, small: { "font-size": "80%" },
  ul: { margin: "0", padding: "0", "list-style": "none" }, ol: { margin: "0", padding: "0", "list-style": "none" },
  a: { color: "inherit", "text-decoration": "inherit" }, hr: { margin: "0", border: "0 solid" },
  img: { display: "block", "max-width": "100%", height: "auto" }, svg: { display: "block" },
  button: FIELD, input: FIELD, textarea: FIELD, table: { "border-collapse": "collapse" }, td: { padding: "0" }, th: { padding: "0" },
};

export const baselineFor = (tag: string): Readonly<Record<string, string>> => BY_TAG[tag] ?? {};

/** Styles that would change how a layer reacts on the canvas. They are kept in the document and exported. */
export const CANVAS_INERT = new Set(["transition", "cursor", "pointer-events", "user-select", "resize"]);

/** Typed line breaks show as line breaks unless the layer sets its own rule. */
export function effectiveStyles(node: LayerNode): Readonly<Record<string, string>> {
  return node.text?.includes("\n") && !node.styles["white-space"] ? { ...node.styles, "white-space": "pre-line" } : node.styles;
}
