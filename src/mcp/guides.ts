export const GUIDE_TOPICS = [
  "canvas-instructions",
  "short-edits",
  "tokens-and-themes",
  "components-and-overrides",
  "tailwind-and-export",
  "layout-and-typography",
] as const;

export type GuideTopic = typeof GUIDE_TOPICS[number];

export interface GuideDocument {
  readonly topic: GuideTopic;
  readonly title: string;
  readonly content: string;
}

const GUIDES: Readonly<Record<GuideTopic, GuideDocument>> = {
  "canvas-instructions": {
    topic: "canvas-instructions",
    title: "GOAT Canvas Agent Workflow",
    content: `# GOAT Canvas Agent Workflow

GOAT Canvas stores designs as sanitized HTML/CSS artboards organized into pages, layers, reusable components, and design tokens.

## Core Loop
1. **Look around** with \`read_layers\` and \`screenshot\`. Both take a page ID for everything on a page, an artboard ID or a layer ID. \`list_frames\` lists pages.
2. **Edit** with \`patch_layers\`. It finds layers by name or text, so a known layer needs no read first. Read \`short-edits\` before you copy a screen, use a part again, or change the same thing in many places.
3. **Check** the layer you changed: \`screenshot({ id, pad: 40 })\`. Look at the whole artboard once at the end: \`screenshot({ id, maxWidth: 720 })\`.
4. **Export** with \`read_code\`. Its answers are large. Ask for the layer you need.

Other tools: \`import_html\` (HTML+Tailwind), \`patch_tokens\`, \`patch_pages\`, \`measure_layers\`, \`read_styles\`, \`list_fonts\`.

## Concurrency & Safety
- Pass the frame \`rev\` you read as \`expectedRev\` on \`patch_layers\`, \`import_html\`, \`create_component\`, \`instantiate_component\`, and \`patch_pages\` (when deleting pages). When an edit touches multiple artboards (including linked component instances), pass \`{ [artboardId]: rev }\`.
- Locked layers and artboards, and everything in them, are refused with \`layer_locked\`. If you are meant to change one, unlock it in the same call with \`{op: "toggle", locked: false}\`, or pass \`overrideLocked: true\`. A new value or name of a token is no edit of the layers that use it.
- Edits show the person a quiet frame around the artboard for 30 seconds. Before a longer job call \`mark_working({ nodeIds, label })\`, and \`clear_working()\` at the end.
- Pass \`contentHash.tokens\` as \`expectedTokenHash\` on \`patch_tokens\`.
- A change is answered after it is in the shared storage. Each artboard is saved on its own, as a whole or not at all. What is saved stays. If only a part could be saved, the answer is \`partly_saved\` and \`artboards\` names each one as \`stored\`, \`conflict\`, \`unknown\`, \`refused\` or \`not_tried\`. Send the operations for \`not_tried\` again.
- \`unconfirmed\` means that the storage has not answered. Read again before you send anything twice.
- Several agents and people can work at once. An ID that you choose for a new layer gets a random ending, so go on with the IDs from the answer (\`ids\`, \`createdIds\`).
- All HTML/CSS inputs pass through a strict sanitizer. Disallowed tags (\`<script>\`, \`<iframe>\`), event handlers (\`on*\`), \`javascript:\` URLs, \`data-*\` attributes, and external \`url()\` values are stripped and listed in \`dropped[]\`. JSX expressions/fragments are rejected with \`jsx_not_supported\`.

## More Guides
Call \`read_guide\` with:
- \`short-edits\` — Editing, copying and reusing layers in few characters
- \`tokens-and-themes\` — Design tokens (4 kinds), \`$token\` bindings, and \`@theme\` CSS export
- \`components-and-overrides\` — Reusable masters, linked instances, and local overrides
- \`tailwind-and-export\` — Importing HTML+Tailwind markup and exporting React/HTML/CSS
- \`layout-and-typography\` — Flexbox/grid sizing, bounds inspection, and font discovery`,
  },
  "short-edits": {
    topic: "short-edits",
    title: "Short Edits",
    content: `# Short Edits

All of this is one \`patch_layers\` call and one undo step. If one op is wrong, nothing is applied. Each artboard is saved on its own, and \`artboards\` in the answer names the outcome of each. Use IDs that you have. Names save a read when you know them.

## Edit without reading
\`{"op":"update","find":"Pay now","text":"Pay later","styles":{"color":"#0b6b45"}}\`
- \`find\` is a whole name or text, or an object: \`{"name":"Title","in":"Checkout","tag":"h1"}\`. \`in\` takes the name or ID of an artboard or page, or the ID of a layer, and means what is inside it, not the artboard or layer itself.
- Several matches are refused and listed with IDs. \`"all":true\` changes every match on one page. Instances follow their component and are left out.
- \`nth\` counts matches inside one artboard or layer (\`in\`) and needs \`expectedRev\`. Names and \`nth\` mean the layers as they were before the call.
- \`{"op":"update","find":"14 days","old":"14","text":"30"}\` exchanges a part of a text. Only then a part of it is enough to find it.
- \`found\` in the answer says what was hit. After a timeout, read before you send a copy or a delete again.

## Copy a screen and change it
\`[{"op":"duplicate","nodeId":"<screen>","as":"b","name":"Checkout, error","styles":{"left":1520,"top":0}},
 {"op":"update","nodeId":"@b/<ID of the original title>","text":"Payment failed"},
 {"op":"delete","find":{"name":"Total","in":"@b"}}]\`
\`as\` names what an op makes. \`@b\` is its ID, and \`@b/<ID>\` the copy of that layer.

## Use a part again
In the \`html\` of insert and replace, write a reference instead of the markup:
\`<use-layer id="n4k2..."/>\` or \`<use-layer name="Rail" in="Checkout"/>\`
With changes inside the copy, by name, text or the ID in the original:
\`<use-layer name="Row 1" in="Inbox" rename="Row 2"><set name="Title">New order</set><set id="n7x1..." style="color:#0b6b45">09:41</set></use-layer>\`
- It makes a copy. If the layer is a component, it makes a linked instance, and later changes of the component reach it.
- To keep a set of icons and parts, put them by name on an artboard of their own, such as "Parts".

## Change one drawing everywhere
\`{"op":"replace","find":{"like":"<ID of one of them>"},"all":true,"node":{"html":"<svg ...>...</svg>"}}\`
\`like\` finds the same drawing in any size or color. Outlines mark drawings without a name, such as \`svg@e8b8\`: the same mark is the same drawing. A replaced layer keeps its place, link and state, and its ID if the tag is the same.

## Rewrite a part
\`read_layers({ id, format: "brief" })\` gives short HTML in which drawings and components are references. Change it and send it back with replace. Leave \`canvas-id\` and the references where they are: they keep links, states and components with their layers. \`notes\` in the answer says what got lost. An artboard itself cannot be replaced, only the layers inside it.
A box around a layer: \`{"op":"replace","nodeId":"<ID>","node":{"html":"<div style=\\"padding:16px\\"><use-layer id=\\"<the same ID>\\"/></div>"}}\`. Layers of the replaced part that the new HTML names move there with all they have.

## Many artboards
\`{"op":"arrange","parentId":"<page ID>","columns":4,"gap":80}\` puts all artboards of a page in rows. With \`nodeIds\` it takes some, in this order. \`patch_pages\` makes and renames pages.`,
  },
  "tokens-and-themes": {
    topic: "tokens-and-themes",
    title: "Design Tokens & Themes",
    content: `# Design Tokens & Themes

Design tokens live at the document level (\`doc.tokens\`) and are referenced inside layer styles and drawn SVG attributes using canonical \`$token-name\` syntax.

## Four Token Kinds
GOAT Canvas classifies every token into one of four kinds:
- **\`Color\`** (\`color-\` prefix, e.g. \`color-primary\`: \`"#0b6b45"\`)
- **\`Spacing\`** (\`spacing-\` prefix, e.g. \`spacing-card\`: \`"24px"\`)
- **\`Radius\`** (\`radius-\` prefix, e.g. \`radius-md\`: \`"8px"\`)
- **\`Font\`** (\`font-\` prefix, e.g. \`font-display\`: \`"'Inter', sans-serif"\`)

## Reading & Exporting Tokens
- \`list_tokens({ format: "json", includeUsage: true })\` returns canonical stored names (\`color-primary\`), resolved values, kind, optional usage counts/node IDs, and \`contentHash.tokens\`.
- \`list_tokens({ prefix: "color-", format: "tailwind" })\` or \`read_code({ format: "theme-css" })\` outputs a deterministic Tailwind v4 \`@theme { ... }\` block.
- \`list_tokens({ format: "css" })\` outputs \`:root { --name: value; }\` custom properties.

## Mutating Tokens with \`patch_tokens\`
All operations of one call are one undo step, with optional \`expectedTokenHash\`. If one is invalid, none is applied. A new name is saved before the artboards that use it, and an old one is removed after the last artboard has let go of it:
- **Upsert**: \`{ op: "upsert", name: "color-primary", value: "#0b6b45", kind?: "Color" }\` (when \`kind\` is provided, the prefix is ensured automatically; values may reference other tokens as \`$name\` or \`var(--name)\`).
- **Rename**: \`{ op: "rename", from: "color-primary", to: "color-accent" }\` rewrites every exact \`$from\` reference across tokens, layer styles, and drawn SVG attributes and bumps affected artboard \`rev\` values.
- **Delete**: \`{ op: "delete", name: "color-old", replaceWith?: "color-accent" }\` refuses deleting any in-use token unless \`replaceWith\` is provided to rebind all references first.

## Conventions
- Prefer longhand style properties (\`background-color\`, \`border-color\`, \`border-width\`) when binding \`$token\` references.
- Cyclic references, missing references, unsafe CSS values, and >1,000 tokens are rejected, and then nothing is applied.`,
  },
  "components-and-overrides": {
    topic: "components-and-overrides",
    title: "Components & Overrides",
    content: `# Components & Overrides

Any container layer or artboard without nested components can become a reusable master component.

## Lifecycle
1. **Promote**: \`create_component({ nodeId, expectedRev })\` marks a frame or container as a master (\`component: true\`).
2. **Instantiate**: \`instantiate_component({ nodeId, parentId, index?, expectedRev })\` creates a linked instance (\`instanceOf: masterId\`) whose descendants map back via \`sourceId\`. Pass a page ID as \`parentId\` to instantiate a frame component as a new artboard.
3. **Override locally**: Edit an instance or descendant with \`patch_layers\` (\`update_text\`, \`update_style\`, \`update_attrs\`, \`rename\`, \`toggle\`, \`set_link\`). Changed fields are recorded in \`overrides[]\` and stay preserved when the master updates.
4. **Find and reset**: \`list_components()\` lists all masters with their instances and texts. \`reset_instance_overrides({ nodeId, fields? })\` gives an instance back to its master, or only fields such as \`["text"]\`.
5. **Detach**: Use \`patch_layers\` with \`{ op: "detach_instance", nodeId }\` before structurally inserting, moving, duplicating, or deleting child layers inside an instance.

## Revision Guards on Propagation
When editing a master component whose instances live on other artboards, propagation updates every linked artboard in the same transaction. Supply \`expectedRev\` as \`{ [masterFrameId]: rev, [instanceFrameId]: rev }\`. On a conflict, read the \`details.currentRev\` map and retry.`,
  },
  "tailwind-and-export": {
    topic: "tailwind-and-export",
    title: "HTML+Tailwind Authoring & Code Export",
    content: `# HTML+Tailwind Authoring & Code Export

## Importing HTML + Tailwind (HTML Only — No JSX Expressions)
- **Dedicated import**: \`import_html({ parentId, html, index?, viewportWidth?, expectedRev?, label? })\` parses plain HTML (up to 512 KiB) with Tailwind utility classes (\`class="..."\` or quoted \`className="..."\`), CSS custom properties (\`var(--token)\`), and inline CSS (\`style="..."\`) into sanitized canvas layers.
- **Inline in patches**: Pass \`parseTailwind: true\` on a \`patch_layers\` \`insert\` op to combine Tailwind authoring with other edits in one undo step.
- **No JSX expressions**: JSX fragments (\`<>...</>\`), attribute expressions (\`onClick={() => ...}\`, \`style={{ ... }}\`), and JSX comments (\`{/* ... */}\`) are rejected with \`jsx_not_supported\`. Convert them to plain HTML with inline \`style="..."\` and quoted \`class="..."\`.
- **Sanitization**: Active tags, event handlers, external \`url()\`, and \`data-*\` framework attributes are stripped and listed in \`dropped[]\`.
- **Responsive breakpoints**: Pass \`viewportWidth\` (or insert into an existing artboard whose width is used automatically) so \`sm:\`, \`md:\`, \`lg:\`, \`xl:\`, \`2xl:\` utilities resolve deterministically.
- **Token linking**: \`var(--name)\` references and palette utilities matching existing \`doc.tokens\` automatically link as \`$name\` bindings.

## Exporting Code with \`read_code\`
- \`format: "react"\` (default) — React component with Tailwind v4 utility classes.
- \`format: "react-inline"\` — React component with strictly JSON-serialized inline \`style={...}\` objects.
- \`format: "html"\` — Sanitized HTML fragment with inline \`style="..."\` declarations.
- \`format: "html-standalone"\` — Complete self-contained HTML document with reset, token custom properties, and deduplicated classes.
- \`format: "theme-css"\` — Document tokens as a Tailwind v4 \`@theme\` CSS block (\`id\` optional).
- Set \`includeNodeIds: true\` to attach \`data-node-id\` attributes for traceability; leave \`false\` (default) for clean production output.`,
  },
  "layout-and-typography": {
    topic: "layout-and-typography",
    title: "Layout, Inspection & Typography",
    content: `# Layout, Inspection & Typography

## Inspecting Geometry & Computed Styles
- \`measure_layers({ ids })\` inspects 1–100 nodes in one call, returning artboard-local \`bounds\`, \`canvasBounds\`, \`measured\` (\`true\` from live DOM \`getBoundingClientRect()\`, \`false\` from deterministic layout estimation), \`textContent\`, component/instance metadata, \`rev\`, and \`notFound[]\`.
- \`read_styles({ ids, properties? })\` returns effective cascaded styles for 1–100 nodes with every \`$token\` expanded to its resolved CSS value plus \`notFound[]\`.
- \`find_layers({ query?, tag?, like?, styleFilters?, frameId?, limit? })\` filters layers by text, tag, drawing, or resolved CSS properties (with color normalization) and returns a \`byFrame\` breakdown alongside matched layers.
- Answers stay below 4,000 characters unless you ask for more. \`truncated\` and \`hint\` say what is missing and how to get it.

## Managing Pages with \`patch_pages\`
- \`patch_pages({ ops, expectedRev?, label? })\` creates, renames, reorders, or deletes pages in one undo step. A page is removed after its artboards, each of which is saved on its own.
- \`create\` never switches the person's active page.
- \`reorder\` requires a complete permutation of all existing page IDs (no omissions or duplicates).
- \`delete\` refuses the last remaining page and refuses non-empty pages unless \`force: true\` is passed.

## Layout & Typography Rules
- Artboards position via \`left\`, \`top\`, \`width\`, \`height\` in \`px\` (8–20,000 px). \`position: fixed\` and \`sticky\` are stripped because layers stay inside their artboard.
- Prefer flexbox (\`display: flex\`, \`flex-direction\`, \`gap\`, \`padding\`) or CSS Grid over absolute coordinates for responsive frames.
- Call \`list_fonts({ familyNames? })\` to inspect built-in stacks, document-used font families, and browser-loaded fonts (\`document.fonts\`). Unloaded families appear non-fatally in \`missing[]\`.`,
  },
};

export function getGuide(topic: string): GuideDocument | null {
  return Object.hasOwn(GUIDES, topic) ? GUIDES[topic as GuideTopic] : null;
}
