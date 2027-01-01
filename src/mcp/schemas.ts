/** The JSON Schema subset these tools need. `checkArgs` in engine.ts enforces it. */
export interface Schema {
  readonly type?: "object" | "string" | "number" | "integer" | "boolean" | "array" | readonly ["string", "null"];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
  readonly minItems?: number;
  readonly minLength?: number;
  readonly enum?: readonly (string | number)[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly additionalProperties?: boolean;
  readonly default?: string | number | boolean;
}
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly inputSchema: Schema;
}

export const NAMESPACE = "app.goat_canvas";
const text = (description: string): Schema => ({ type: "string", description });
const object = (properties: Record<string, Schema>, required: readonly string[] = []): Schema => ({ type: "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false });
const target = text("Artboard or layer ID");

const expectedRev: Schema = {
  description: "The rev you read, or {artboardId: rev} for every existing source, destination and affected instance artboard. A stale rev applies nothing and answers conflict",
};
const index: Schema = { type: "integer", description: "Place among the parent's children, counted without the moved layer" };

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: "list_frames",
    description: "List artboard frames on the current or specified page.",
    readOnly: true,
    inputSchema: object({ pageId: text("Page ID. Default: the open page. Use \"all\" for every page") }),
  },
  {
    name: "read_layers",
    description: "Read the layer tree or sanitized HTML of a frame or layer.",
    readOnly: true,
    inputSchema: object({
      id: target,
      format: { type: "string", enum: ["tree", "html"], default: "tree" },
      depth: { type: "integer", minimum: 0, maximum: 48, default: 8, description: "Levels of child layers in a tree" },
    }, ["id"]),
  },
  {
    name: "find_layers",
    description: "Search layers by text, tag, or name across frames.",
    readOnly: true,
    inputSchema: object({
      query: text("Words to find in the name or text, upper and lower case alike"),
      tag: text("Only this tag, such as button"),
      frameId: text("Only inside this artboard"),
      limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    }),
  },
  {
    name: "patch_layers",
    description: "Apply layer patch operations as one undo step. Each artboard is saved on its own, as a whole or not at all, and the answer names the outcome of each.",
    readOnly: false,
    inputSchema: object({
      ops: {
        type: "array",
        minItems: 1,
        description: "Applied in order as one undo step. If one is invalid, none is applied",
        items: {
          type: "object",
          required: ["op"],
          properties: {
            op: { type: "string", enum: ["insert", "update_style", "update_text", "update_attrs", "rename", "toggle", "move", "duplicate", "delete", "create_component", "instantiate_component", "detach_instance", "set_link"] },
            nodeId: text("Layer or artboard ID. Every op except insert needs it"),
            parentId: text("Parent layer for insert, move, duplicate or instantiate_component. A page ID places an artboard"),
            index,
            linkToArtboardId: { type: ["string", "null"], description: "set_link: destination artboard ID, or null to remove the link" },
            transition: { type: "string", enum: ["instant", "fade", "slide"], description: "set_link: navigation effect (default instant)" },
            node: { type: "object", description: "insert: {html} with inline styles, or {id?, tag, name?, text?, styles?, attrs?, children?}. An id that you choose gets a random ending in the open app. Go on with the IDs from the answer (ids, createdIds)" },
            styles: { type: "object", description: "update_style: CSS properties in kebab-case. null removes one. On an artboard left, top, width and height set its place and size" },
            attrs: { type: "object", description: "update_attrs: attributes. null removes one" },
            text: text("update_text"),
            name: text("rename"),
            hidden: { type: "boolean", description: "toggle" },
            locked: { type: "boolean", description: "toggle" },
          },
        },
      },
      expectedRev,
      label: text("Name of the undo step"),
    }, ["ops"]),
  },
  {
    name: "read_selection",
    description: "Read the currently selected frame/layer IDs (also attached as composer chips).",
    readOnly: true,
    inputSchema: object({}),
  },
  {
    name: "screenshot",
    description: "Render a PNG data URL snapshot of a frame or layer at 1x, 2x, or 3x scale.",
    readOnly: true,
    inputSchema: object({ id: target, scale: { type: "integer", enum: [1, 2, 3], default: 1 } }, ["id"]),
  },
  {
    name: "read_code",
    description: "Export clean React+Tailwind or inline-CSS HTML for a frame or layer.",
    readOnly: true,
    inputSchema: object({ id: target, format: { type: "string", enum: ["react", "html"], default: "react" } }, ["id"]),
  },
  {
    name: "comments",
    description: "List, add, reply to, or resolve canvas comment pins.",
    readOnly: false,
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
    description: "Make a layer or artboard a reusable component. Its ID becomes the master ID.",
    readOnly: false,
    inputSchema: object({ nodeId: target, expectedRev }, ["nodeId"]),
  },
  {
    name: "instantiate_component",
    description: "Insert a linked instance of a master. Edit its layers to override text, fill or visibility. Returns the new ID in createdIds.",
    readOnly: false,
    inputSchema: object({
      nodeId: text("Master component ID"),
      parentId: text("Destination container ID, or a page ID for a new artboard instance"),
      index, expectedRev,
    }, ["nodeId", "parentId"]),
  },
];
