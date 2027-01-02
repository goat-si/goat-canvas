import { exportInlineHtml, exportReactTailwind } from "../core/codegen.ts";
import { visibleComments } from "../core/comments.ts";
import type { CommentAnchor } from "../core/comments.ts";
import { isId } from "../core/ids.ts";
import { applyLayerPatches, framesTouchedBy, PatchError } from "../core/patch.ts";
import { ancestorsOf, rootIdOf, subtreeIds } from "../core/tree.ts";
import type { CanvasComment, CanvasDoc, LayerNodeInput, LayerPatchOp, PatchResult } from "../core/types.ts";
import { NAMESPACE, type Schema, TOOLS } from "./schemas.ts";

export type ScreenshotScale = 1 | 2 | 3;

/** What the tools need from the place they run in: the open app, or a document file. */
export interface McpHost {
  /** True when a person has the canvas open, so that there is a selection. */
  readonly live: boolean;
  getDoc(): CanvasDoc;
  getPageId(): string;
  getSelection(): readonly string[];
  /**
   * IDs for new layers, for a document that others change too. A host that runs a call again gives the same ones again: `index` is the
   * operation, `of` the layer that is copied, or the ID that the caller has chosen.
   */
  newId?(prefix: string, index: number, of?: string): string;
  /**
   * What stays the same when the call runs again: the artboard that an `expectedRev` without a name was first meant for, and the IDs of
   * the layers that the caller has named.
   */
  readonly pin?: { frame?: string; ids?: Record<string, string> };
  /**
   * Publish the exact result that passed all revision checks, inside the same exclusive call. `uses` are the artboards that the
   * operations name, or whose revision the caller expects, whether they change or not.
   */
  commit(result: PatchResult, label: string, uses: readonly string[]): void | Promise<void>;
  comment(anchor: CommentAnchor, author: string, body: string): CanvasComment | Promise<CanvasComment>;
  reply(id: string, author: string, body: string): void | Promise<void>;
  resolve(id: string, resolved: boolean): void | Promise<void>;
  screenshot(id: string, scale: 1 | 2): Promise<{ dataUrl: string; width: number; height: number }>;
  /**
   * Runs one call on the newest document and answers once its change is stored. A host whose document others can change too
   * needs it. It may run `work` again on a newer document, and can hand it another host to work on. `guarded` says that the
   * caller has named the revisions it has read.
   */
  exclusive?<T>(writes: boolean, work: (on?: McpHost) => Promise<T>, guarded: boolean): Promise<T>;
}

export class ToolError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    if (details) this.details = details;
  }
}

const typeOf = (value: unknown) => (Array.isArray(value) ? "array" : value === null ? "null" : Number.isInteger(value) ? "integer" : typeof value);
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function check(schema: Schema, value: unknown, path: string): void {
  const type = typeOf(value);
  const matches = !schema.type || (typeof schema.type === "string"
    ? type === schema.type || (schema.type === "number" && type === "integer")
    : schema.type.some((choice) => choice === type));
  if (!matches) {
    throw new ToolError("invalid_args", `${path} must be ${schema.type}, not ${type}`, { path, expected: schema.type, received: type });
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new ToolError("invalid_args", `${path} must be a finite number`, { path });
  }
  if (schema.enum && !schema.enum.includes(value as never)) {
    throw new ToolError("invalid_args", `${path} must be one of ${schema.enum.join(", ")}`, { path, allowed: schema.enum });
  }
  if (typeof value === "string" && schema.minLength !== undefined && value.length < schema.minLength) {
    throw new ToolError("invalid_args", `${path} must be at least ${schema.minLength} characters`, { path, minLength: schema.minLength });
  }
  if (typeof value === "number" && ((schema.minimum ?? value) > value || (schema.maximum ?? value) < value)) {
    throw new ToolError("invalid_args", `${path} must be between ${schema.minimum} and ${schema.maximum}`, { path, minimum: schema.minimum, maximum: schema.maximum });
  }
  if (type === "array") {
    const items = value as unknown[];
    if (schema.minItems !== undefined && items.length < schema.minItems) {
      throw new ToolError("invalid_args", `${path} must contain at least ${schema.minItems} item(s)`, { path, minItems: schema.minItems });
    }
    if (schema.items) items.forEach((item, i) => check(schema.items!, item, `${path}[${i}]`));
  }
  if (type === "object" && schema.properties) {
    const input = value as Record<string, unknown>;
    for (const name of schema.required ?? []) {
      if (input[name] === undefined) {
        throw new ToolError("invalid_args", `${path}.${name} is missing`, { path: `${path}.${name}`, field: name });
      }
    }
    for (const [name, item] of Object.entries(input)) {
      const property = schema.properties[name];
      if (property) {
        if (item !== undefined) check(property, item, `${path}.${name}`);
      } else if (schema.additionalProperties === false) {
        throw new ToolError("invalid_args", `${path}.${name} is not known. Known: ${Object.keys(schema.properties).join(", ") || "none"}`, {
          path: `${path}.${name}`,
          known: Object.keys(schema.properties),
        });
      }
    }
  }
}

type Args = Record<string, any>;

function validateOps(ops: readonly Record<string, unknown>[]): void {
  ops.forEach((raw, opIndex) => {
    const op = raw.op;
    const requireField = (field: string, ok: boolean, expected: string) => {
      if (!ok) {
        throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}] (${String(op)}): ${field} must be ${expected}`, { opIndex, op, field, expected });
      }
    };
    const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
    switch (op) {
      case "insert":
        requireField("parentId", nonEmpty(raw.parentId), "a non-empty string");
        requireField("node", isPlainObject(raw.node), "an object");
        break;
      case "update_style":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("styles", isPlainObject(raw.styles), "an object");
        break;
      case "update_text":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("text", typeof raw.text === "string", "a string");
        break;
      case "update_attrs":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("attrs", isPlainObject(raw.attrs), "an object");
        break;
      case "rename":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("name", typeof raw.name === "string", "a string");
        break;
      case "toggle":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("hidden|locked", typeof raw.hidden === "boolean" || typeof raw.locked === "boolean", "at least one boolean (hidden or locked)");
        break;
      case "set_link":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("linkToArtboardId", raw.linkToArtboardId === null || nonEmpty(raw.linkToArtboardId), "an artboard ID or null");
        break;
      case "instantiate_component":
      case "move":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        requireField("parentId", nonEmpty(raw.parentId), "a non-empty string");
        break;
      case "create_component":
      case "detach_instance":
      case "duplicate":
      case "delete":
        requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string");
        break;
      default:
        throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}].op is unknown`, { opIndex, op });
    }
  });
}

function rootOf(doc: CanvasDoc, id: string): string {
  const root = isId(id) && doc.nodes[id] ? rootIdOf(doc, id) : null;
  if (!root) throw new ToolError("not_found", `No artboard or layer ${id}${hintFor(doc, id)}`, { id });
  return root;
}

/** How many characters a host adds to an ID that an agent has chosen. */
const ENDING = 12;
const startOf = (id: string) => id.slice(0, 64 - ENDING - 1) + "-";
/** An agent can go on using the ID that it has chosen, although the layer got one of its own. */
function hintFor(doc: CanvasDoc, id: unknown): string {
  const like = typeof id === "string" ? Object.keys(doc.nodes).filter((key) => key.length === startOf(id).length + ENDING && key.startsWith(startOf(id))).slice(0, 5) : [];
  return like.length === 0 ? "" : `. Layers that were inserted under this name have the ID ${like.join(" or ")}`;
}

/**
 * Two agents can choose the same ID at the same moment, each for a layer in another artboard. Then the document would take them for
 * one layer. So each layer gets an ID that nobody else can choose, which begins with the chosen one. Later operations of the same
 * call can use the chosen ID.
 */
function ownIds(host: McpHost, ops: readonly LayerPatchOp[]): { ops: readonly LayerPatchOp[]; ids: Record<string, string> } {
  const ids: Record<string, string> = {};
  if (!host.newId) return { ops, ids };
  const { nodes, pages } = host.getDoc();
  const before = host.pin?.ids ?? {};
  /** Layers that this call deletes. A new one under the same ID is another layer. */
  const gone = new Set<string>();
  const own = (index: number, node: LayerNodeInput): LayerNodeInput => {
    // What is no layer at all, and the ID of a page, are looked at by the operation itself.
    if (typeof node !== "object" || node === null || "html" in node) return node;
    const { id } = node;
    if (isId(id) && !pages.some((page) => page.id === id) && (!nodes[id] || gone.has(id) || Object.hasOwn(before, id))) {
      if (Object.hasOwn(ids, id)) throw new ToolError("id_in_use", `ID ${id} is already in use. Nothing was applied`, { opIndex: index });
      ids[id] = before[id] ?? host.newId!(startOf(id), index, id);
    }
    return { ...node, ...(isId(id) && ids[id] ? { id: ids[id] } : {}), ...(Array.isArray(node.children) ? { children: node.children.map((child) => own(index, child)) } : {}) };
  };
  const mapped = ops.map((op, index) => {
    const next: Record<string, unknown> = { ...op };
    for (const key of ["nodeId", "parentId", "linkToArtboardId"]) if (typeof next[key] === "string" && Object.hasOwn(ids, next[key])) next[key] = ids[next[key]];
    if (op.op === "insert") next.node = own(index, op.node);
    if (op.op === "delete" && nodes[op.nodeId]) for (const layer of subtreeIds(nodes, op.nodeId)) gone.add(layer);
    return next as unknown as LayerPatchOp;
  });
  if (host.pin) host.pin.ids = ids;
  return { ops: mapped, ids };
}

function describeFrame(doc: CanvasDoc, id: string) {
  const { x, y, width, height, rev, pageId } = doc.frames[id]!;
  const node = doc.nodes[id]!;
  return { id, name: node.name, pageId, x, y, width, height, rev, layers: subtreeIds(doc.nodes, id).length - 1, hidden: Boolean(node.hidden), locked: Boolean(node.locked) };
}

function tree(doc: CanvasDoc, id: string, depth: number): Record<string, unknown> {
  const node = doc.nodes[id]!;
  return {
    id, tag: node.tag, name: node.name, ...(node.text !== undefined ? { text: node.text } : {}), styles: node.styles,
    ...(Object.keys(node.attrs).length > 0 ? { attrs: node.attrs } : {}), ...(node.hidden ? { hidden: true } : {}), ...(node.locked ? { locked: true } : {}),
    ...(node.component ? { component: true } : {}),
    ...(node.instanceOf ? { instanceOf: node.instanceOf } : {}),
    ...(node.sourceId ? { sourceId: node.sourceId } : {}),
    ...(node.overrides ? { overrides: node.overrides } : {}),
    ...(node.linkToArtboardId ? { linkToArtboardId: node.linkToArtboardId, transition: node.transition ?? "instant" } : {}),
    ...(node.children.length === 0 ? {} : depth > 0 ? { children: node.children.map((child) => tree(doc, child, depth - 1)) } : { childCount: node.children.length }),
  };
}

const describeComment = (comment: CanvasComment) => ({
  id: comment.id, pageId: comment.pageId, frameId: comment.frameId, layerId: comment.nodeId, resolved: comment.resolved,
  messages: comment.messages.map(({ author, body, at }) => ({ author, body, at: new Date(at).toISOString() })),
});

function checkRev(doc: CanvasDoc, touched: readonly string[], expected: unknown, pin: McpHost["pin"] = {}): void {
  if (expected === undefined || expected === null) return;
  let wanted: Record<string, unknown>;
  if (typeof expected === "number") {
    if (!Number.isInteger(expected) || expected < 0) {
      throw new ToolError("invalid_args", "expectedRev must be a non-negative integer or {artboardId: rev}", { expectedRev: expected });
    }
    if (touched.length > 1) throw new ToolError("invalid_args", "expectedRev must be {artboardId: rev} when the ops touch several artboards", { frames: touched });
    pin.frame ??= touched[0];
    wanted = pin.frame ? { [pin.frame]: expected } : {};
  } else if (typeOf(expected) === "object") {
    wanted = expected as Record<string, unknown>;
    for (const [id, rev] of Object.entries(wanted)) {
      if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0) {
        throw new ToolError("invalid_args", `expectedRev.${id} must be a non-negative integer`, { frameId: id, expectedRev: rev });
      }
    }
  } else {
    throw new ToolError("invalid_args", "expectedRev must be a number or {artboardId: rev}");
  }
  const current: Record<string, number | null> = {};
  for (const [id, rev] of Object.entries(wanted)) {
    const now = isId(id) ? doc.frames[id]?.rev ?? null : null;
    if (now !== rev) current[id] = now;
  }
  if (Object.keys(current).length > 0) throw new ToolError("conflict", "The artboard changed since you read it. Read it again, then patch. Nothing was applied", { currentRev: current });
  const missing = touched.filter((id) => !Object.hasOwn(wanted, id));
  if (missing.length > 0) throw new ToolError("invalid_args", "expectedRev must name every artboard the ops touch", { missing });
}

async function patch(host: McpHost, wanted: readonly LayerPatchOp[], expectedRev: unknown, label: string) {
  validateOps(wanted);
  const before = host.getDoc();
  const { ops, ids } = ownIds(host, wanted);
  const direct = framesTouchedBy(before, ops);
  checkRev(before, direct, expectedRev, host.pin);
  try {
    const result = applyLayerPatches(before, ops, host.newId ? { newId: (prefix, index, of) => host.newId!(prefix, index, of) } : {});
    const { doc, created, changed, dropped, frames } = result;
    // A layer that is not allowed gets no ID. One that the same call has deleted again keeps it, because instances can hold copies of it.
    const known = Object.fromEntries(Object.entries(ids).filter(([, id]) => doc.nodes[id] || ops.some(({ op }) => op === "delete")));
    // The operands include deleted artboards and unchanged masters. Propagation can
    // also change an existing artboard that wasn't named anywhere in the request.
    const indirect = frames.filter((id) => before.frames[id] && !direct.includes(id));
    if (indirect.length) checkRev(before, [...direct, ...indirect], expectedRev, host.pin);
    const links = ops.flatMap((op) => (op.op === "set_link" && op.linkToArtboardId ? [op.linkToArtboardId] : []));
    await host.commit(result, label, [...new Set([...direct, ...links.filter((id) => before.frames[id]), ...(isPlainObject(expectedRev) ? Object.keys(expectedRev) : [])])]);
    return {
      applied: ops.length, created, createdIds: created, ...(Object.keys(known).length > 0 ? { ids: known } : {}), changed, dropped, frames,
      rev: Object.fromEntries(frames.map((id) => [id, doc.frames[id]!.rev])),
      summary: `Applied ${ops.length} op${ops.length === 1 ? "" : "s"} (${created.length} created, ${dropped.length} dropped)`,
    };
  } catch (error) {
    if (error instanceof PatchError) {
      const op = ops[error.index] as Partial<Record<string, unknown>> | undefined;
      const hint = error.code === "not_found" ? [op?.nodeId, op?.parentId].filter((id) => !isId(id) || !before.nodes[id]).map((id) => hintFor(before, id)).join("") : "";
      throw new ToolError(error.code, `${error.message}${hint}. Nothing was applied`, { opIndex: error.index });
    }
    throw error;
  }
}

const handlers: Record<string, (host: McpHost, args: Args) => unknown> = {
  list_frames(host, { pageId = host.getPageId() }) {
    const doc = host.getDoc();
    const pages = pageId === "all" ? doc.pages : doc.pages.filter((page) => page.id === pageId);
    if (pages.length === 0) throw new ToolError("not_found", `No page ${pageId}`, { pages: doc.pages.map(({ id, name }) => ({ id, name })) });
    return { pages: doc.pages.map(({ id, name, frameIds }) => ({ id, name, frames: frameIds.length, open: id === host.getPageId() })), frames: pages.flatMap((page) => page.frameIds.map((id) => describeFrame(doc, id))) };
  },
  read_layers(host, { id, format = "tree", depth = 8 }) {
    const doc = host.getDoc();
    const frameId = rootOf(doc, id);
    const head = { id, frameId, rev: doc.frames[frameId]!.rev, format };
    return format === "html" ? { ...head, html: exportInlineHtml(doc, id) } : { ...head, layer: tree(doc, id, depth) };
  },
  find_layers(host, { query = "", tag, frameId, limit = 50 }) {
    const doc = host.getDoc();
    if (frameId !== undefined && !(isId(frameId) && doc.frames[frameId])) throw new ToolError("not_found", `No artboard ${frameId}`, { frameId });
    const needle = String(query).trim().toLowerCase();
    const cleanTag = tag !== undefined ? String(tag).trim().toLowerCase() : "";
    if (!needle && !cleanTag) throw new ToolError("invalid_args", "query or tag is missing");
    const frames = frameId ? [frameId] : doc.pages.flatMap((page) => page.frameIds);
    const found = frames.flatMap((frame) => subtreeIds(doc.nodes, frame).map((id) => ({ frame, node: doc.nodes[id]! })))
      .filter(({ node }) => (!cleanTag || node.tag.toLowerCase() === cleanTag) && (!needle || `${node.name}\n${node.text ?? ""}`.toLowerCase().includes(needle)));
    return {
      total: found.length,
      layers: found.slice(0, limit).map(({ frame, node }) => ({
        id: node.id, name: node.name, tag: node.tag, ...(node.text ? { text: node.text } : {}), frameId: frame, rev: doc.frames[frame]!.rev,
        path: ancestorsOf(doc, node.id).map((item) => item.name).reverse().join(" / "),
      })),
    };
  },
  patch_layers(host, { ops, expectedRev, label }) {
    return patch(host, ops, expectedRev, label ? String(label).slice(0, 80) : "Agent edit");
  },
  create_component(host, { nodeId, expectedRev }) {
    return patch(host, [{ op: "create_component", nodeId }], expectedRev, "Create component");
  },
  instantiate_component(host, { nodeId, parentId, index, expectedRev }) {
    return patch(host, [{ op: "instantiate_component", nodeId, parentId, index }], expectedRev, "Create instance");
  },
  read_selection(host) {
    const doc = host.getDoc();
    return {
      live: host.live, pageId: host.getPageId(),
      selection: host.getSelection().filter((id) => doc.nodes[id]).map((id) => {
        const node = doc.nodes[id]!;
        const frameId = rootOf(doc, id);
        return { id, kind: id === frameId ? "frame" : "layer", name: node.name, tag: node.tag, ...(node.text ? { text: node.text } : {}), frameId, frameName: doc.nodes[frameId]!.name, rev: doc.frames[frameId]!.rev };
      }),
    };
  },
  async screenshot(host, { id, scale = 1 }) {
    rootOf(host.getDoc(), id);
    const validScale = scale as ScreenshotScale;
    try {
      const render = host.screenshot as (targetId: string, targetScale: ScreenshotScale) => Promise<{ dataUrl: string; width: number; height: number }>;
      return { id, scale: validScale, mimeType: "image/png", ...(await render(id, validScale)) };
    } catch (error) {
      if (error instanceof ToolError) throw error;
      throw new ToolError("screenshot_failed", error instanceof Error ? error.message : "The picture could not be drawn");
    }
  },
  read_code(host, { id, format = "react" }) {
    const doc = host.getDoc();
    const frameId = rootOf(doc, id);
    return { id, frameId, rev: doc.frames[frameId]!.rev, format, code: format === "html" ? exportInlineHtml(doc, id) : exportReactTailwind(doc, id) };
  },
  async comments(host, { action = "list", commentId, id, body, author = "Agent", pageId, includeResolved = false }) {
    if (action === "list") return { comments: visibleComments(host.getDoc(), pageId).filter((comment) => includeResolved || !comment.resolved).map(describeComment) };
    if (action === "add" || action === "reply") {
      if (!String(body ?? "").trim()) throw new ToolError("invalid_args", "body is missing", { field: "body" });
    }
    if (action === "add") {
      if (!String(id ?? "").trim()) throw new ToolError("invalid_args", "id is missing", { field: "id" });
      const frameId = rootOf(host.getDoc(), id);
      return { comment: describeComment(await host.comment({ pageId: host.getDoc().frames[frameId]!.pageId, nodeId: id }, author, body)) };
    }
    if (!String(commentId ?? "").trim()) throw new ToolError("invalid_args", "commentId is missing", { field: "commentId" });
    if (!isId(commentId) || !host.getDoc().comments[commentId]) throw new ToolError("not_found", `No comment ${commentId}`, { commentId });
    if (action === "reply") await host.reply(commentId, author, body);
    else await host.resolve(commentId, action === "resolve");
    return { comment: describeComment(host.getDoc().comments[commentId]!) };
  },
};

export interface McpEngine {
  readonly tools: typeof TOOLS;
  /** Runs a tool by its bare or full name. Rejects with ToolError. */
  call(name: string, args?: unknown): Promise<unknown>;
}

export function createEngine(host: McpHost): McpEngine {
  return {
    tools: TOOLS,
    async call(name, args) {
      if (typeof name !== "string" || !name.trim()) {
        throw new ToolError("unknown_tool", "Tool name must be a non-empty string");
      }
      const bare = name.startsWith(`${NAMESPACE}.`) ? name.slice(NAMESPACE.length + 1) : name;
      const tool = TOOLS.find((item) => item.name === bare);
      if (!tool) throw new ToolError("unknown_tool", `No tool ${name}. Known: ${TOOLS.map((item) => item.name).join(", ")}`);
      const input = args === undefined ? {} : args;
      check(tool.inputSchema, input, bare);
      const work = async (on: McpHost = host) => handlers[bare]!(on, input as Args);
      const writes = !tool.readOnly && (bare !== "comments" || ((input as Args).action ?? "list") !== "list");
      const { expectedRev } = input as Args;
      return host.exclusive ? host.exclusive(writes, work, expectedRev !== undefined && expectedRev !== null) : work();
    },
  };
}

type Content = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string };
export interface CallResult {
  readonly content: readonly Content[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

/** A tool call in the result form of MCP. A failed call is a result with `isError`, so that the model can read why. */
export async function callForMcp(engine: McpEngine, name: string, args: unknown): Promise<CallResult> {
  try {
    const value = (await engine.call(name, args)) as Record<string, unknown>;
    if (typeof value.dataUrl === "string") {
      const { dataUrl, ...rest } = value;
      return { content: [{ type: "image", data: (dataUrl as string).slice((dataUrl as string).indexOf(",") + 1), mimeType: "image/png" }, { type: "text", text: JSON.stringify(rest) }], structuredContent: rest };
    }
    return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
  } catch (error) {
    const failure = { error: error instanceof ToolError ? error.code : "tool_failed", message: error instanceof Error ? error.message : String(error), ...(error instanceof ToolError ? error.details : {}) };
    return { content: [{ type: "text", text: JSON.stringify(failure) }], isError: true };
  }
}
