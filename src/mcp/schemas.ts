import { ARRANGE_MODES } from "../core/arrange.ts";
import { MAX_IMPORT_HTML_BYTES } from "../core/importHtml.ts";
import { TOKEN_KINDS } from "../core/tokenStudio.ts";
import { GUIDE_TOPICS } from "./guides.ts";

export type SchemaPrimitive = "object" | "string" | "number" | "integer" | "boolean" | "array" | "null";

/** The JSON Schema subset these tools need. `check` in engine.ts enforces every field. */
export interface Schema {
  readonly type?: SchemaPrimitive | readonly SchemaPrimitive[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly enum?: readonly (string | number)[];
  readonly minimum?: number;
  readonly maximum?: number;
  /** `false` rejects unknown keys; a `Schema` validates every map entry value as a typed record map. */
  readonly additionalProperties?: boolean | Schema;
  readonly default?: string | number | boolean;
}

/** Standard MCP 2025-11-25 / SDK 1.32 tool annotations. */
export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly annotations: ToolAnnotations;
  readonly inputSchema: Schema;
}

export const NAMESPACE = "app.goat_canvas";
const text = (description: string): Schema => ({ type: "string", description });
const object = (properties: Record<string, Schema>, required: readonly string[] = []): Schema => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});
const recordMap = (valueSchema: Schema, description: string): Schema => ({
  type: "object",
  description,
  additionalProperties: valueSchema,
});
const target = text("Artboard or layer ID");

const expectedRev: Schema = {
  description: "The rev you read, or {artboardId: rev} for every artboard the ops name or change. A stale one applies nothing",
};
const expectedTokenHash: Schema = text("Optional contentHash.tokens from list_tokens or list_frames for optimistic concurrency control");
const index: Schema = { type: "integer", description: "Place among the parent's children, counted without the moved layer" };
const batchIds: Schema = {
  type: "array",
  minItems: 1,
  maxItems: 100,
  items: { type: "string", minLength: 1, maxLength: 128, description: "Artboard or layer ID" },
  description: "1 to 100 artboard or layer IDs to inspect",
};

const overrideLocked: Schema = { type: "boolean", description: "Also change locked layers. Otherwise they are refused with layer_locked" };

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const MUTATE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE_MUTATE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: "read_guide",
    description: "Read curated GOAT Canvas authoring guides on demand by topic (start with \"canvas-instructions\").",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      topic: { type: "string", enum: GUIDE_TOPICS, description: "Guide topic name" },
    }, ["topic"]),
  },
  {
    name: "list_frames",
    description: "List pages and artboards: ID, name, place, size and rev. To see what is on a page, use read_layers or screenshot with the page ID.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({ pageId: text("Page ID. Default: the open page. Use \"all\" for every page"), cursor: text("nextCursor of the answer before"), full: { type: "boolean", description: "All artboards with all fields, whatever the size" } }),
  },
  {
    name: "read_layers",
    description: "Read what is in a layer, artboard or page. Large ones come as an outline, one line a layer with its ID and text.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      id: text("Layer, artboard or page ID"),
      format: { type: "string", enum: ["outline", "brief", "tree", "html"], description: "brief: short HTML to edit and send back with replace. tree, html: everything, large. Default: tree if small, else outline" },
      depth: { type: "integer", minimum: 0, maximum: 48, description: "Levels. Default: as many as fit (tree: 8)" },
      styles: { type: "boolean", description: "outline: add the styles of each layer" },
      drawings: { type: "boolean", description: "outline: show the shapes inside drawings" },
      maxChars: { type: "integer", minimum: 500, maximum: 200000, description: "outline, brief: size limit. Default 4000" },
      cursor: text("outline: nextCursor of the answer before"),
    }, ["id"]),
  },
  {
    name: "find_layers",
    description: "Search layers by text, tag, drawing or CSS styles, with counts per artboard. patch_layers can find a layer by itself.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      query: { type: "string", maxLength: 500, description: "Words to find in the name or text, upper and lower case alike" },
      tag: { type: "string", maxLength: 64, description: "Only this tag, such as button" },
      like: text("Only layers that hold the same as this one, such as the same drawing in any size or color. Layer ID"),
      styleFilters: recordMap({ type: ["string", "number"] }, "Resolved CSS property-value pairs to match (e.g. {\"background-color\": \"#ffffff\"})"),
      frameId: text("Only inside this artboard"),
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Return this many in full. Default: as many as fit into 4000 characters" },
    }),
  },
  {
    name: "patch_layers",
    description: "Change layers in one undo step. read_guide(\"short-edits\") shows how to edit, copy and reuse without reading first. Each artboard is saved on its own, as a whole or not at all, and the answer names the outcome of each.",
    readOnly: false,
    annotations: DESTRUCTIVE_MUTATE,
    inputSchema: object({
      ops: {
        type: "array",
        minItems: 1,
        maxItems: 500,
        description: "Applied in order as one undo step. If one is invalid, none is applied",
        items: {
          type: "object",
          required: ["op"],
          additionalProperties: false,
          properties: {
            op: { type: "string", enum: ["insert", "update", "replace", "update_style", "update_text", "update_attrs", "rename", "toggle", "move", "duplicate", "delete", "create_component", "instantiate_component", "detach_instance", "set_link", "arrange"], description: "update: any of name, text, styles, attrs, hidden, locked at once. replace: node takes the place of a layer. arrange: artboards in rows" },
            nodeId: text("Layer or artboard ID, @name, or @name/ID for the copy of that layer"),
            nodeIds: { type: "array", minItems: 1, maxItems: 500, items: { type: "string" }, description: "Several instead of nodeId" },
            find: {
              type: ["string", "object"],
              description: "Instead of nodeId (insert: the parent): a whole name or text, or these fields. Several matches are refused",
              additionalProperties: false,
              properties: {
                name: { type: "string" }, text: { type: "string" }, tag: { type: "string" }, like: text("ID of a layer with the same drawing or content"),
                in: text("Artboard or page name, ID, or @name"), nth: { type: "integer", description: "1 first, -1 last. Needs in and expectedRev" },
              },
            },
            all: { type: "boolean", description: "find: change every match" },
            as: text("Names the layer this op makes or finds. Later ops use @name"),
            copiedIds: { type: "boolean", description: "duplicate, instantiate_component: return the old and new ID of every layer" },
            parentId: text("Parent layer ID or @name for insert, move, duplicate, instantiate_component. A page ID places an artboard, or arranges all of a page"),
            index,
            linkToArtboardId: { type: ["string", "null"], description: "set_link: destination artboard ID, or null to remove the link" },
            transition: { type: "string", enum: ["instant", "fade", "slide"], description: "set_link: navigation effect (default instant)" },
            node: { type: "object", description: "insert, replace: {html} with inline styles, or {id?, tag, name?, text?, styles?, attrs?, children?}. In html, <use-layer name=\"Rail\" in=\"Inbox\"/> places a layer again. An id that you choose gets a random ending in the open app. Go on with the IDs from the answer (ids, createdIds)" },
            parseTailwind: { type: "boolean", description: "insert: html has Tailwind classes" },
            viewportWidth: { type: "number", minimum: 1, maximum: 20000, description: "parseTailwind: width in px for responsive classes" },
            styles: recordMap({ type: ["string", "number", "null"] }, "CSS in kebab-case, also for duplicate and instantiate_component. null removes one. On an artboard left, top, width and height set its place and size"),
            attrs: recordMap({ type: ["string", "number", "boolean", "null"] }, "Attributes. null removes one"),
            text: text("New text"),
            old: text("Only this part of the old text turns into text"),
            columns: { type: "integer", minimum: 1, maximum: 100, description: "arrange: artboards in a row. Default: all" },
            gap: { type: "number", minimum: 0, maximum: 10000, description: "arrange: default 80" },
            name: text("New name, also for duplicate and instantiate_component"),
            hidden: { type: "boolean" },
            locked: { type: "boolean" },
          },
        },
      },
      expectedRev,
      label: { type: "string", maxLength: 120, description: "Name of the undo step" },
      overrideLocked,
    }, ["ops"]),
  },
  {
    name: "mark_working",
    description: "Show the person where you are working, before a longer job. Edits mark their artboards by themselves.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      nodeIds: { ...batchIds, maxItems: 24, description: "Artboards or layers" },
      label: { type: "string", minLength: 1, maxLength: 60, description: "What you are doing, such as Drawing the error state" },
      ttlMs: { type: "integer", minimum: 1000, maximum: 60000, description: "Goes out after this time. Default 30000" },
    }, ["nodeIds"]),
  },
  {
    name: "clear_working",
    description: "Take the working marks away when you are done.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({ nodeIds: { ...batchIds, description: "Default: all marks" } }),
  },
  {
    name: "read_selection",
    description: "Read the currently selected frame/layer IDs (also attached as composer chips).",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({ full: { type: "boolean", description: "All of them with all fields, whatever the size" } }),
  },
  {
    name: "screenshot",
    description: "Draw a layer, an artboard, a part of it, or several on one sheet. Cost grows with pixels: crop to the change, or use maxWidth.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      id: text("Layer, artboard, or a page for a sheet of its artboards"),
      ids: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", minLength: 1, maxLength: 128 }, description: "Instead of id: several on one sheet" },
      scale: { type: "number", minimum: 0.1, maximum: 3, default: 1 },
      maxWidth: { type: "integer", minimum: 64, maximum: 2000, description: "Largest width. 720 is enough for a layout" },
      region: {
        type: "object", required: ["x", "y", "width", "height"], additionalProperties: false, description: "Only this part, in pixels from the top left of id",
        properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number", minimum: 1 }, height: { type: "number", minimum: 1 } },
      },
      pad: { type: "number", minimum: 0, maximum: 2000, description: "Pixels to show around a layer" },
      background: { type: "string", enum: ["artboard", "transparent"], description: "transparent: only the layer, without what is behind it" },
      unless: text("key of an earlier picture. No picture if it would look the same"),
    }),
  },
  {
    name: "read_code",
    description: "Export React+Tailwind, React inline-style, HTML fragment, standalone HTML, or Tailwind @theme CSS.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      id: text("Artboard or layer ID (optional when format is \"theme-css\")"),
      format: { type: "string", enum: ["react", "react-inline", "html", "html-standalone", "theme-css"], default: "react" },
      includeNodeIds: { type: "boolean", default: false, description: "When true, include data-node-id attributes; when false (default), strip internal IDs" },
    }),
  },
  {
    name: "read_asset",
    description: "Export vector SVG, a clickable prototype of a page, or the whole document, if it has at most 30,000 characters.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      id: text("svg: artboard or layer. prototype-html: page or artboard. canvas-json: not needed"),
      format: { type: "string", enum: ["svg", "prototype-html", "canvas-json"] },
    }, ["format"]),
  },
  {
    name: "comments",
    description: "List, add, reply to, or resolve canvas comment pins.",
    readOnly: false,
    annotations: MUTATE,
    inputSchema: object({
      action: { type: "string", enum: ["list", "add", "reply", "resolve", "reopen"], default: "list" },
      commentId: text("reply, resolve, reopen"),
      id: text("add: the artboard or layer to pin to"),
      body: text("add, reply"),
      author: text("Name shown on the comment. Default: Agent"),
      pageId: text("list: only this page"),
      includeResolved: { type: "boolean", default: false },
    }),
  },
  {
    name: "create_component",
    description: "Promote a layer or artboard to a master component. See read_guide(\"components-and-overrides\") for rules.",
    readOnly: false,
    annotations: MUTATE,
    inputSchema: object({ nodeId: target, expectedRev }, ["nodeId"]),
  },
  {
    name: "instantiate_component",
    description: "Insert a linked component instance; edit layers to override. See read_guide(\"components-and-overrides\").",
    readOnly: false,
    annotations: MUTATE,
    inputSchema: object({
      nodeId: text("Master component ID"),
      parentId: text("Destination container ID, or a page ID for a new artboard instance"),
      index,
      expectedRev,
    }, ["nodeId", "parentId"]),
  },
  {
    name: "list_components",
    description: "List all components with ID, name, place, number of instances and the names of the texts inside.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({}),
  },
  {
    name: "reset_instance_overrides",
    description: "Give an instance, or one layer in it, back to its component. See read_guide(\"components-and-overrides\").",
    readOnly: false,
    annotations: DESTRUCTIVE_MUTATE,
    inputSchema: object({
      nodeId: text("Instance, or a layer inside one"),
      fields: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1, maxLength: 80 }, description: "Only these, such as text, styles.color or styles. Default: all" },
      expectedRev,
    }, ["nodeId"]),
  },
  {
    name: "arrange_layers",
    description: "Align, distribute or tidy up artboards or absolute layers, from where they are drawn.",
    readOnly: false,
    annotations: MUTATE,
    inputSchema: object({
      nodeIds: batchIds,
      mode: { type: "string", enum: ARRANGE_MODES },
      gap: { type: "number", minimum: 0, maximum: 10000, description: "tidy: smallest gap. Default 16" },
      expectedRev,
    }, ["nodeIds", "mode"]),
  },
  {
    name: "list_tokens",
    description: "List document design tokens (Color, Spacing, Radius, Font) as JSON, :root CSS, or Tailwind @theme CSS.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      prefix: { type: "string", maxLength: 64, description: "Optional token name prefix filter (e.g. \"color-\")" },
      format: { type: "string", enum: ["json", "css", "tailwind"], default: "json" },
      includeUsage: { type: "boolean", default: false, description: "Include usage counts and referencing layer/token IDs" },
    }),
  },
  {
    name: "patch_tokens",
    description: "Upsert, rename, or delete design tokens (Color/Spacing/Radius/Font). See read_guide(\"tokens-and-themes\"). One undo step. The token list and each artboard that changes are saved on their own, and the answer names the outcome of each.",
    readOnly: false,
    annotations: DESTRUCTIVE_MUTATE,
    inputSchema: object({
      ops: {
        type: "array",
        minItems: 1,
        maxItems: 500,
        description: "Applied in order as one undo step. If one is invalid, none is applied",
        items: {
          type: "object",
          required: ["op"],
          additionalProperties: false,
          properties: {
            op: { type: "string", enum: ["upsert", "rename", "delete"] },
            name: { type: "string", minLength: 1, maxLength: 68, description: "upsert, delete: canonical token name (optional $ or -- prefix)" },
            value: { type: ["string", "number"], description: "upsert: CSS value or $token / var(--token) reference" },
            kind: { type: "string", enum: TOKEN_KINDS, description: "upsert, rename: optional token kind (Color, Spacing, Radius, Font) to ensure canonical prefix" },
            from: { type: "string", minLength: 1, maxLength: 68, description: "rename: existing canonical token name" },
            to: { type: "string", minLength: 1, maxLength: 68, description: "rename: new canonical token name" },
            replaceWith: { type: "string", minLength: 1, maxLength: 68, description: "delete: optional replacement token name to rebind references before deleting an in-use token" },
          },
        },
      },
      expectedTokenHash,
      label: { type: "string", maxLength: 120, description: "Name of the undo step" },
      overrideLocked,
    }, ["ops"]),
  },
  {
    name: "import_html",
    description: "Import sanitized HTML+Tailwind (<=512 KiB, no JSX expressions). See read_guide(\"tailwind-and-export\").",
    readOnly: false,
    annotations: MUTATE,
    inputSchema: object({
      parentId: text("Destination container layer ID or page ID"),
      html: { type: "string", minLength: 1, maxLength: MAX_IMPORT_HTML_BYTES, description: "Plain HTML+Tailwind snippet (<=512 KiB; JSX expressions/fragments are rejected)" },
      index,
      viewportWidth: { type: "number", minimum: 1, maximum: 20000, description: "Viewport width in px for responsive Tailwind prefixes (defaults to target artboard width)" },
      expectedRev,
      label: { type: "string", maxLength: 120, description: "Name of the undo step" },
    }, ["parentId", "html"]),
  },
  {
    name: "read_styles",
    description: "Read effective cascaded styles for 1 to 100 layers with all $token references expanded.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      ids: batchIds,
      properties: { type: "array", minItems: 1, maxItems: 200, items: { type: "string", minLength: 1, maxLength: 80 }, description: "Only these CSS properties" },
    }, ["ids"]),
  },
  {
    name: "measure_layers",
    description: "Measure live or estimated layout bounds, textContent, component metadata, and rev for 1 to 100 layers.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      ids: batchIds,
      fields: { type: "array", minItems: 1, maxItems: 30, items: { type: "string", minLength: 1, maxLength: 40 }, description: "Only these fields, such as bounds, canvasBounds, children, textContent, styles" },
    }, ["ids"]),
  },
  {
    name: "list_fonts",
    description: "List loaded browser fonts, built-in stacks, and document-used font families, reporting missing families non-fatally.",
    readOnly: true,
    annotations: READ_ONLY,
    inputSchema: object({
      familyNames: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 120 }, description: "Optional font family names to check availability for" },
    }),
  },
  {
    name: "patch_pages",
    description: "Create, rename, reorder, or delete canvas pages. See read_guide(\"layout-and-typography\") for guards. One undo step. Deleting a page deletes its artboards one by one, and the answer names the outcome of each.",
    readOnly: false,
    annotations: DESTRUCTIVE_MUTATE,
    inputSchema: object({
      ops: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        description: "Applied in order as one undo step. If one is invalid, none is applied",
        items: {
          type: "object",
          required: ["op"],
          additionalProperties: false,
          properties: {
            op: { type: "string", enum: ["create", "rename", "reorder", "delete"] },
            pageId: { type: "string", minLength: 1, maxLength: 128, description: "rename, delete: existing page ID" },
            name: { type: "string", minLength: 1, maxLength: 120, description: "create, rename: page display name" },
            index: { type: "integer", minimum: 0, description: "create: optional 0-based page position" },
            pageIds: { type: "array", minItems: 1, maxItems: 500, items: { type: "string", minLength: 1, maxLength: 128 }, description: "reorder: complete permutation of all existing page IDs" },
            force: { type: "boolean", description: "delete: required (true) to delete a page that still holds artboards" },
          },
        },
      },
      expectedRev,
      label: { type: "string", maxLength: 120, description: "Name of the undo step" },
      overrideLocked,
    }, ["ops"]),
  },
];
