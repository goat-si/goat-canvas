import { createDoc } from "./pages.ts";
import { applyLayerPatches } from "./patch.ts";
import type { CanvasDoc, LayerTreeInput, StyleInput } from "./types.ts";

const INK = "#15181c";
const MUTED = "#5c636b";
const LINE = "#e2e4e8";
const SOFT = "#f5f6f7";
const GREEN = "#0b6b45";

let serial = 0;
type Extra = Omit<LayerTreeInput, "tag" | "name" | "styles" | "children" | "text">;
/** Demo IDs are fixed, so two tabs that open the first time at once write the same document. */
function el(tag: string, name: string, styles: StyleInput, inside?: string | LayerTreeInput[], extra: Extra = {}): LayerTreeInput {
  serial += 1;
  return { id: `demo-${serial}`, tag, name, styles, ...(typeof inside === "string" ? { text: inside } : inside ? { children: inside } : {}), ...extra };
}
const row = (gap: number, more: StyleInput = {}): StyleInput => ({ display: "flex", "align-items": "center", gap, ...more });
const stack = (gap: number, more: StyleInput = {}): StyleInput => ({ display: "flex", "flex-direction": "column", gap, ...more });

const logo = () =>
  el("div", "Brand", row(10), [
    el("svg", "Mark", { width: 22, height: 22, "flex-shrink": 0 }, [
      el("path", "Tray", { fill: "none", stroke: GREEN, "stroke-width": 2, "stroke-linejoin": "round" }, undefined, { attrs: { d: "M3 13v6h16v-6" } }),
      el("path", "Pen", { fill: "none", stroke: GREEN, "stroke-width": 2, "stroke-linejoin": "round" }, undefined, { attrs: { d: "M11 2v12M7 10l4 4 4-4" } }),
    ], { attrs: { viewBox: "0 0 22 22", "aria-hidden": "true" } }),
    el("span", "Wordmark", { "font-size": 17, "font-weight": 650, "letter-spacing": "-0.01em" }, "Quillport"),
  ]);

const change = (kind: string, title: string, source: string, last = false) =>
  el("div", `Change: ${title.slice(0, 18)}`, row(16, { padding: "14px 0", ...(last ? {} : { "border-bottom": `1px solid ${LINE}` }) }), [
    el("span", "Kind", { width: 64, "font-size": 13, "font-weight": 600, color: kind === "New" ? GREEN : MUTED }, kind),
    el("span", "Title", { flex: 1, "font-size": 15, color: INK }, title),
    el("span", "Source", { "font-size": 13, color: MUTED, "font-variant-numeric": "tabular-nums" }, source),
  ]);

function hero(): LayerTreeInput {
  return el("section", "SaaS hero", { left: 0, top: 0, width: 1280, height: 800, background: "#ffffff", color: INK, ...stack(0) }, [
    el("header", "Top bar", row(32, { padding: "0 56px", height: 72, "border-bottom": `1px solid ${LINE}` }), [
      logo(),
      el("nav", "Links", row(28, { flex: 1, "padding-left": 24, "font-size": 15, color: MUTED }), [
        el("a", "Product link", {}, "Product", { attrs: { href: "#product" } }),
        el("a", "Pricing link", {}, "Pricing", { attrs: { href: "#pricing" } }),
        el("a", "Docs link", {}, "Docs", { attrs: { href: "#docs" } }),
      ]),
      el("a", "Sign in", { "font-size": 15 }, "Sign in", { attrs: { href: "#sign-in" } }),
      el("button", "Bar button", { background: INK, color: "#ffffff", padding: "9px 16px", "border-radius": 8, "font-size": 15, "font-weight": 550 }, "Start free"),
    ]),
    el("div", "Pitch", stack(24, { padding: "72px 56px 56px" }), [
      el("h1", "Headline", { "font-size": 68, "font-weight": 680, "line-height": 1.04, "letter-spacing": "-0.035em", "max-width": 900 }, "Release notes, drafted from what you merged"),
      el("p", "Lead", { "font-size": 20, "line-height": 1.5, color: MUTED, "max-width": 620 }, "Quillport reads your merged pull requests and writes a draft your customers can follow. You edit, approve and publish."),
      el("div", "Actions", row(12, { "margin-top": 8 }), [
        el("button", "Primary action", { background: GREEN, color: "#ffffff", padding: "14px 22px", "border-radius": 10, "font-size": 17, "font-weight": 600 }, "Connect a repository"),
        el("button", "Secondary action", { background: "#ffffff", color: INK, padding: "13px 21px", "border-radius": 10, border: `1px solid ${LINE}`, "font-size": 17, "font-weight": 550 }, "See a sample draft"),
      ]),
    ]),
    el("div", "Draft preview", { flex: 1, margin: "0 56px", border: `1px solid ${LINE}`, "border-bottom": "none", "border-radius": "14px 14px 0 0", background: SOFT, padding: "24px 24px 0", overflow: "hidden" }, [
      el("div", "Draft sheet", { background: "#ffffff", border: `1px solid ${LINE}`, "border-radius": "10px 10px 0 0", padding: "24px 32px", height: "100%" }, [
        el("div", "Draft header", row(12, { "padding-bottom": 12 }), [
          el("h2", "Draft title", { flex: 1, "font-size": 22, "font-weight": 650, "letter-spacing": "-0.01em" }, "Version 4.2"),
          el("span", "Draft state", { "font-size": 13, "font-weight": 600, color: MUTED, border: `1px solid ${LINE}`, "border-radius": 6, padding: "4px 10px" }, "Waiting for approval"),
        ]),
        change("New", "Invite teammates from the project page", "#318, #322"),
        change("Fixed", "Exports keep the order you chose in the table", "#327"),
        change("Faster", "Search answers while you are still typing", "#331, #334", true),
      ]),
    ]),
  ]);
}

const included = (text: string) =>
  el("li", text.slice(0, 24), row(12, { "font-size": 15 }), [
    el("svg", "Tick", { width: 16, height: 16, "flex-shrink": 0 }, [
      el("path", "Stroke", { fill: "none", stroke: GREEN, "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" }, undefined, { attrs: { d: "M3 8.5l3.2 3.2L13 5" } }),
    ], { attrs: { viewBox: "0 0 16 16", "aria-hidden": "true" } }),
    el("span", "Text", {}, text),
  ]);

function pricing(): LayerTreeInput {
  return el("section", "Pricing card", { left: 0, top: 940, width: 1280, height: 600, background: SOFT, color: INK, ...row(96), padding: "0 56px" }, [
    el("div", "Pricing pitch", stack(16, { flex: 1 }), [
      el("h2", "Pricing headline", { "font-size": 48, "font-weight": 680, "line-height": 1.08, "letter-spacing": "-0.03em", "max-width": 560 }, "Pay for the people who write, not for the ones who read"),
      el("p", "Pricing lead", { "font-size": 19, color: MUTED, "max-width": 480 }, "Everyone in your company can follow a draft and comment on it. Only editors need a seat."),
    ]),
    el("div", "Card", stack(20, { width: 420, "flex-shrink": 0, background: "#ffffff", border: `1px solid ${LINE}`, "border-radius": 16, padding: 32, "box-shadow": "0 1px 2px rgba(21, 24, 28, 0.06)" }), [
      el("div", "Plan", stack(6), [
        el("h3", "Plan name", { "font-size": 20, "font-weight": 650 }, "Team"),
        el("p", "Plan summary", { "font-size": 15, color: MUTED }, "For one product and the people who ship it."),
      ]),
      el("div", "Price", row(8, { "align-items": "baseline" }), [
        el("span", "Amount", { "font-size": 48, "font-weight": 680, "letter-spacing": "-0.03em", "line-height": 1, "font-variant-numeric": "tabular-nums" }, "$24"),
        el("span", "Per", { "font-size": 15, color: MUTED }, "per editor each month"),
      ]),
      el("button", "Choose plan", { background: INK, color: "#ffffff", padding: "13px 16px", "border-radius": 10, "font-size": 16, "font-weight": 600 }, "Choose Team"),
      el("ul", "Included", stack(12, { "padding-top": 20, "border-top": `1px solid ${LINE}` }), [
        included("Unlimited repositories"), included("Drafts in 12 languages"), included("Approval before anything goes out"), included("Email and in-app publishing"),
      ]),
    ]),
  ]);
}

const update = (title: string, body: string) =>
  el("div", title.slice(0, 24), stack(4, { padding: "16px 0", "border-bottom": `1px solid ${LINE}` }), [
    el("h3", "Heading", { "font-size": 17, "font-weight": 600, "line-height": 1.35 }, title),
    el("p", "Body", { "font-size": 15, color: MUTED, "line-height": 1.45 }, body),
  ]);

function mobile(): LayerTreeInput {
  return el("section", "Mobile review", { left: 1360, top: 0, width: 390, height: 844, background: "#ffffff", color: INK, ...stack(0) }, [
    el("header", "App bar", row(12, { padding: "20px 20px 12px" }), [logo()]),
    el("div", "Content", stack(4, { flex: 1, padding: "16px 20px" }), [
      el("p", "Status", { "font-size": 15, "font-weight": 600, color: GREEN }, "Ready for you to review"),
      el("h1", "Release title", { "font-size": 32, "font-weight": 680, "line-height": 1.12, "letter-spacing": "-0.025em" }, "What is new in 4.2"),
      el("div", "Updates", stack(0, { "margin-top": 12, "border-top": `1px solid ${LINE}` }), [
        update("Invite teammates from the project page", "Open a project, choose Share and add an email address."),
        update("Exports keep your order", "CSV and PDF files now follow the order you see in the table."),
        update("Search as you type", "Results appear with the first letters and narrow down from there."),
      ]),
    ]),
    el("div", "Approval bar", row(12, { padding: "16px 20px 32px", "border-top": `1px solid ${LINE}` }), [
      el("button", "Edit draft", { flex: 1, padding: "14px 0", border: `1px solid ${LINE}`, "border-radius": 12, "font-size": 16, "font-weight": 600 }, "Edit"),
      el("button", "Publish", { flex: 2, padding: "15px 0", background: GREEN, color: "#ffffff", "border-radius": 12, "font-size": 16, "font-weight": 600 }, "Approve and publish"),
    ]),
  ]);
}

/** The artboards of a first visit. They go through the same patch engine as any other edit. */
export function createDemoDoc(): CanvasDoc {
  serial = 0;
  const empty = createDoc("Quillport launch");
  const frames = [{ ...hero(), id: "demo-hero" }, { ...pricing(), id: "demo-pricing" }, { ...mobile(), id: "demo-mobile" }];
  const { doc, dropped } = applyLayerPatches(empty, frames.map((node) => ({ op: "insert", parentId: "page-1", node }) as const));
  if (dropped.length > 0) throw new Error(`Demo document has disallowed content: ${dropped.join("; ")}`);
  return doc;
}
