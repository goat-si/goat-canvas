import type { LayerTreeInput, StyleInput } from "../core/types.ts";
import { PRESETS } from "../interaction/presets.ts";

export interface ArtboardSize {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}
const SCREENS: readonly ArtboardSize[] = [...PRESETS, { name: "Laptop", width: 1280, height: 800 }, { name: "Small tablet", width: 768, height: 1024 }];
/** Screens from wide to narrow, then the picture that a shared link shows. */
export const ARTBOARDS: readonly ArtboardSize[] = [...[...SCREENS].sort((a, b) => b.width - a.width), { name: "OG card", width: 1200, height: 630 }];

export interface Block {
  readonly name: string;
  readonly words: string;
  /** Sections fill an artboard from side to side. The others go where the selection is. */
  readonly wide: boolean;
  readonly node: LayerTreeInput;
}

const INK = "#17181b";
const MUTED = "#5c6068";
const LINE = "#dfe1e5";
const SOFT = "#f4f5f7";

type More = Omit<LayerTreeInput, "tag" | "name" | "styles" | "text" | "children">;
const el = (tag: string, name: string, styles: StyleInput, inside?: string | readonly LayerTreeInput[], more: More = {}): LayerTreeInput => ({
  tag, name, styles, ...(typeof inside === "string" ? { text: inside } : inside ? { children: inside } : {}), ...more,
});
const row = (gap: number, more: StyleInput = {}): StyleInput => ({ display: "flex", "align-items": "center", gap, ...more });
const stack = (gap: number, more: StyleInput = {}): StyleInput => ({ display: "flex", "flex-direction": "column", gap, ...more });
const section = (more: StyleInput): StyleInput => ({ width: "100%", "flex-shrink": 0, background: "#ffffff", color: INK, ...more });
const card = (more: StyleInput): StyleInput => ({ background: "#ffffff", color: INK, border: `1px solid ${LINE}`, "border-radius": 14, ...more });

const button = (text = "Button", more: StyleInput = {}) =>
  el("button", "Button", { background: INK, color: "#ffffff", padding: "11px 18px", "border-radius": 8, "font-size": 15, "font-weight": 600, "line-height": 1.3, ...more }, text);
const quiet = (text: string) => button(text, { background: "#ffffff", color: INK, border: `1px solid ${LINE}`, padding: "10px 17px" });
const field = (label: string, type: string, placeholder: string) =>
  el("label", `${label} field`, stack(6, { width: "100%", "max-width": 360, color: INK, "font-size": 14, "font-weight": 550 }), [
    el("span", "Label", {}, label),
    el("input", "Input", { width: "100%", padding: "10px 12px", border: "1px solid #868b94", "border-radius": 8, background: "#ffffff", "font-size": 15, "font-weight": 400 }, undefined, { attrs: { type, placeholder } }),
  ]);
const cell = (title: string, body: string, more: StyleInput = {}) =>
  el("article", title, stack(6, { background: SOFT, "border-radius": 14, padding: 24, "justify-content": "flex-end", ...more }), [
    el("h3", "Title", { "font-size": 19, "font-weight": 650, "letter-spacing": "-0.01em" }, title),
    el("p", "Text", { "font-size": 15, color: more.color === "#ffffff" ? "#c9ccd2" : MUTED }, body),
  ]);

/** Neutral starting points. The words say what belongs there, so that nobody ships an invented claim. */
export const BLOCKS: readonly Block[] = [
  { name: "Hero", words: "header headline landing intro title", wide: true, node: el("section", "Hero", section(stack(20, { padding: "96px 64px", "align-items": "flex-start" })), [
    el("h1", "Headline", { "font-size": 56, "font-weight": 680, "line-height": 1.06, "letter-spacing": "-0.03em", "max-width": 760 }, "Say what it does in one line"),
    el("p", "Lead", { "font-size": 19, color: MUTED, "max-width": 560 }, "Add one or two sentences about who it is for and what gets easier."),
    el("div", "Actions", row(10, { "margin-top": 8, "flex-wrap": "wrap" }), [button("Main action"), quiet("Second action")]),
  ]) },
  { name: "Navbar", words: "navigation header menu top bar links", wide: true, node: el("header", "Navbar", section(row(28, { padding: "0 32px", "min-height": 64, "border-bottom": `1px solid ${LINE}` })), [
    el("span", "Brand", { "font-size": 17, "font-weight": 680, "letter-spacing": "-0.01em" }, "Brand"),
    el("nav", "Links", row(22, { flex: 1, "font-size": 15, color: MUTED }), ["Product", "Pricing", "Docs"].map((text) => el("a", `${text} link`, {}, text, { attrs: { href: `#${text.toLowerCase()}` } }))),
    button("Sign up", { padding: "8px 14px" }),
  ]) },
  { name: "Pricing Card", words: "plan price tier subscription", wide: false, node: el("article", "Pricing card", card(stack(18, { width: 320, padding: 28 })), [
    el("h3", "Plan", { "font-size": 17, "font-weight": 650 }, "Plan name"),
    el("div", "Price", { display: "flex", "align-items": "baseline", gap: 8 }, [
      el("span", "Amount", { "font-size": 44, "font-weight": 680, "line-height": 1, "letter-spacing": "-0.03em", "font-variant-numeric": "tabular-nums" }, "$0"),
      el("span", "Period", { "font-size": 14, color: MUTED }, "per month"),
    ]),
    button("Choose plan", { width: "100%" }),
    el("ul", "Included", stack(10, { "font-size": 15, color: MUTED }), ["First thing included", "Second thing included", "Third thing included"].map((text) => el("li", text, {}, text))),
  ]) },
  { name: "Bento Grid", words: "features cards tiles layout", wide: true, node: el("section", "Bento grid", section({ display: "grid", "grid-template-columns": "repeat(3, minmax(0, 1fr))", "grid-auto-rows": "minmax(200px, auto)", gap: 16, padding: 64 }), [
    cell("Main feature", "Give the most important one the most room.", { "grid-column": "span 2", background: INK, color: "#ffffff" }),
    cell("Second feature", "One short sentence."),
    cell("Third feature", "One short sentence."),
    cell("Fourth feature", "One short sentence with a little more to say.", { "grid-column": "span 2" }),
  ]) },
  { name: "Form Card", words: "sign in login sign up contact email password", wide: false, node: el("div", "Form card", card(stack(18, { width: 360, padding: 28 })), [
    el("h2", "Title", { "font-size": 22, "font-weight": 660, "letter-spacing": "-0.015em" }, "Create your account"),
    field("Email", "email", "name@example.com"),
    field("Password", "password", "At least 12 characters"),
    button("Continue", { width: "100%" }),
  ]) },
  { name: "Button", words: "action cta click", wide: false, node: button() },
  { name: "Badge", words: "tag pill status chip", wide: false, node: el("span", "Badge", { display: "inline-block", "align-self": "flex-start", padding: "3px 9px", "border-radius": 6, background: SOFT, border: `1px solid ${LINE}`, color: INK, "font-size": 13, "font-weight": 600, "line-height": 1.4 }, "Badge") },
  { name: "Avatar", words: "user profile picture initials person", wide: false, node: el("div", "Avatar", row(0, { "justify-content": "center", width: 40, height: 40, "flex-shrink": 0, "border-radius": "50%", background: INK, color: "#ffffff", "font-size": 15, "font-weight": 600 }), [el("span", "Initials", {}, "AB")]) },
  { name: "Input", words: "field text form label", wide: false, node: field("Label", "text", "Placeholder") },
];
