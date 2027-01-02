import { baselineFor, effectiveStyles, INHERITED, MONO, ROOT_STYLES, SANS } from "../core/baseline.ts";
import { exportInlineHtml, exportReactInline, exportReactTailwind, exportStandaloneHtml } from "../core/codegen.ts";
import { parseColor } from "../core/color.ts";
import { visibleComments } from "../core/comments.ts";
import type { CommentAnchor } from "../core/comments.ts";
import { splitTopLevel, toKebab } from "../core/css.ts";
import { isId } from "../core/ids.ts";
import { detectJsxSyntax, importHtml, MAX_IMPORT_HTML_BYTES } from "../core/importHtml.ts";
import { addPage, arrangePages, deletePageWithResult, updatePages } from "../core/pages.ts";
import { applyLayerPatches, framesTouchedBy, PatchError, settle } from "../core/patch.ts";
import { FONTS } from "../core/tailwind.ts";
import { tailwindTheme } from "../core/theme.ts";
import { resolveStyleTokens, resolveTokenValue, tokensToCss } from "../core/tokens.ts";
import { listStudioTokens, patchTokenOps, TOKEN_KINDS, tokenContentHash, TokenPatchError, type TokenPatchOp, tokenUsage, tokenUsageDetails } from "../core/tokenStudio.ts";
import { ancestorsOf, rootIdOf, subtreeIds } from "../core/tree.ts";
import type { CanvasComment, CanvasDoc, LayerNodeInput, LayerPatchOp, PatchResult } from "../core/types.ts";
import { measureFrameLayout } from "../renderer/snapshot.ts";
import { getGuide, GUIDE_TOPICS } from "./guides.ts";
import { NAMESPACE, type Schema, TOOLS } from "./schemas.ts";

export type ScreenshotScale = 1 | 2 | 3;

/** What a caller has named as read: the revisions of artboards, or the whole list of design tokens. null if nothing. */
export type Guard = "artboards" | "tokens" | null;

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
   * needs it. It may run `work` again on a newer document, and can hand it another host to work on. `guard` says that the
   * caller has named the revisions it has read.
   */
  exclusive?<T>(writes: boolean, work: (on?: McpHost) => Promise<T>, guard: Guard): Promise<T>;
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
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

function check(schema: Schema, value: unknown, path: string): void {
  const type = typeOf(value);
  const matches = !schema.type || (typeof schema.type === "string"
    ? type === schema.type || (schema.type === "number" && type === "integer")
    : schema.type.some((choice) => choice === type || (choice === "number" && type === "integer")));
  if (!matches) {
    throw new ToolError("invalid_args", `${path} must be ${Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type}, not ${type}`, {
      path,
      expected: schema.type,
      received: type,
      hint: `Provide a ${Array.isArray(schema.type) ? schema.type.join(" or ") : schema.type} value for ${path}.`,
    });
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new ToolError("invalid_args", `${path} must be a finite number`, { path, hint: `Provide a finite numeric value for ${path}.` });
  }
  if (schema.enum && !schema.enum.includes(value as never)) {
    throw new ToolError("invalid_args", `${path} must be one of ${schema.enum.join(", ")}`, {
      path,
      allowed: [...schema.enum],
      hint: `Choose one of: ${schema.enum.join(", ")}.`,
    });
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      throw new ToolError("invalid_args", `${path} must be at least ${schema.minLength} characters`, { path, minLength: schema.minLength });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw new ToolError("invalid_args", `${path} must be at most ${schema.maxLength} characters`, { path, maxLength: schema.maxLength });
    }
  }
  if (typeof value === "number" && ((schema.minimum ?? value) > value || (schema.maximum ?? value) < value)) {
    throw new ToolError("invalid_args", `${path} must be between ${schema.minimum} and ${schema.maximum}`, { path, minimum: schema.minimum, maximum: schema.maximum });
  }
  if (type === "array") {
    const items = value as unknown[];
    if (schema.minItems !== undefined && items.length < schema.minItems) {
      throw new ToolError("invalid_args", `${path} must contain at least ${schema.minItems} item(s)`, { path, minItems: schema.minItems });
    }
    if (schema.maxItems !== undefined && items.length > schema.maxItems) {
      throw new ToolError("invalid_args", `${path} must contain at most ${schema.maxItems} item(s)`, {
        path,
        maxItems: schema.maxItems,
        hint: `Split requests into batches of at most ${schema.maxItems} items.`,
      });
    }
    if (schema.items) items.forEach((item, i) => check(schema.items!, item, `${path}[${i}]`));
  }
  if (type === "object") {
    const input = value as Record<string, unknown>;
    if (schema.properties) {
      for (const name of schema.required ?? []) {
        if (input[name] === undefined) {
          throw new ToolError("invalid_args", `${path}.${name} is missing`, { path: `${path}.${name}`, field: name, hint: `Include required field "${name}".` });
        }
      }
      for (const [name, item] of Object.entries(input)) {
        const property = schema.properties[name];
        if (property) {
          if (item !== undefined) check(property, item, `${path}.${name}`);
        } else if (schema.additionalProperties === false) {
          const allowed = Object.keys(schema.properties);
          throw new ToolError("invalid_args", `${path}.${name} is not known. Known: ${allowed.join(", ") || "none"}`, {
            path: `${path}.${name}`,
            known: allowed,
            allowed,
            hint: allowed.length > 0 ? `Remove "${name}". Allowed keys: ${allowed.join(", ")}.` : `Remove unknown key "${name}".`,
          });
        } else if (typeof schema.additionalProperties === "object" && item !== undefined) {
          check(schema.additionalProperties, item, `${path}.${name}`);
        }
      }
    } else if (typeof schema.additionalProperties === "object") {
      for (const [name, item] of Object.entries(input)) {
        if (item !== undefined) check(schema.additionalProperties, item, `${path}.${name}`);
      }
    }
  }
}

type Args = Record<string, any>;

function validateImportHtmlSource(html: string, path: string): void {
  if (utf8Bytes(html) > MAX_IMPORT_HTML_BYTES) {
    throw new ToolError("invalid_args", `${path} exceeds the 512 KiB limit (${MAX_IMPORT_HTML_BYTES} bytes)`, {
      path,
      maxBytes: MAX_IMPORT_HTML_BYTES,
      hint: "Split large HTML imports into smaller sections under 512 KiB each.",
    });
  }
  const jsxReason = detectJsxSyntax(html);
  if (jsxReason) {
    throw new ToolError("jsx_not_supported", jsxReason, {
      path,
      hint: "Pass plain HTML with Tailwind classes (class or className=\"...\") and inline CSS style=\"...\". Do not pass JSX expressions or fragments.",
    });
  }
}

function validateOps(ops: readonly Record<string, unknown>[]): void {
  ops.forEach((raw, opIndex) => {
    const op = raw.op;
    const requireField = (field: string, ok: boolean, expected: string) => {
      if (!ok) {
        throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}] (${String(op)}): ${field} must be ${expected}`, {
          path: `patch_layers.ops[${opIndex}].${field}`,
          opIndex,
          op,
          field,
          expected,
        });
      }
    };
    const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
    switch (op) {
      case "insert":
        requireField("parentId", nonEmpty(raw.parentId), "a non-empty string");
        requireField("node", isPlainObject(raw.node), "an object");
        if (raw.parseTailwind === true && isPlainObject(raw.node) && typeof raw.node.html === "string") {
          validateImportHtmlSource(raw.node.html, `patch_layers.ops[${opIndex}].node.html`);
        }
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
        throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}].op is unknown`, { path: `patch_layers.ops[${opIndex}].op`, opIndex, op });
    }
  });
}

function validateTokenOps(ops: readonly Record<string, unknown>[]): TokenPatchOp[] {
  const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  return ops.map((raw, opIndex): TokenPatchOp => {
    const op = raw.op;
    const requireField = (field: string, ok: boolean, expected: string) => {
      if (!ok) {
        throw new ToolError("invalid_args", `patch_tokens.ops[${opIndex}] (${String(op)}): ${field} must be ${expected}`, {
          path: `patch_tokens.ops[${opIndex}].${field}`,
          opIndex,
          op,
          field,
          expected,
        });
      }
    };
    switch (op) {
      case "upsert":
        requireField("name", nonEmpty(raw.name), "a non-empty string");
        requireField("value", typeof raw.value === "string" || typeof raw.value === "number", "a string or number");
        return {
          op: "upsert",
          name: String(raw.name),
          value: raw.value as string | number,
          ...(raw.kind !== undefined ? { kind: raw.kind as typeof TOKEN_KINDS[number] } : {}),
        };
      case "rename":
        requireField("from", nonEmpty(raw.from), "a non-empty string");
        requireField("to", nonEmpty(raw.to), "a non-empty string");
        return {
          op: "rename",
          from: String(raw.from),
          to: String(raw.to),
          ...(raw.kind !== undefined ? { kind: raw.kind as typeof TOKEN_KINDS[number] } : {}),
        };
      case "delete":
        requireField("name", nonEmpty(raw.name), "a non-empty string");
        if (raw.replaceWith !== undefined) requireField("replaceWith", nonEmpty(raw.replaceWith), "a non-empty string");
        return {
          op: "delete",
          name: String(raw.name),
          ...(raw.replaceWith !== undefined ? { replaceWith: String(raw.replaceWith) } : {}),
        };
      default:
        throw new ToolError("invalid_args", `patch_tokens.ops[${opIndex}].op is unknown`, {
          path: `patch_tokens.ops[${opIndex}].op`,
          allowed: ["upsert", "rename", "delete"],
        });
    }
  });
}

function validatePageOps(ops: readonly Record<string, unknown>[]): void {
  const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  ops.forEach((raw, opIndex) => {
    const op = raw.op;
    const requireField = (field: string, ok: boolean, expected: string) => {
      if (!ok) {
        throw new ToolError("invalid_args", `patch_pages.ops[${opIndex}] (${String(op)}): ${field} must be ${expected}`, {
          path: `patch_pages.ops[${opIndex}].${field}`,
          opIndex,
          op,
          field,
          expected,
        });
      }
    };
    switch (op) {
      case "create":
        break;
      case "rename":
        requireField("pageId", nonEmpty(raw.pageId), "a non-empty string");
        requireField("name", nonEmpty(raw.name), "a non-empty string");
        break;
      case "reorder":
        requireField("pageIds", Array.isArray(raw.pageIds) && raw.pageIds.length > 0, "a non-empty array of page IDs");
        break;
      case "delete":
        requireField("pageId", nonEmpty(raw.pageId), "a non-empty string");
        break;
      default:
        throw new ToolError("invalid_args", `patch_pages.ops[${opIndex}].op is unknown`, {
          path: `patch_pages.ops[${opIndex}].op`,
          allowed: ["create", "rename", "reorder", "delete"],
        });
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

function freshnessMeta(doc: CanvasDoc, pageId: string) {
  return {
    docName: doc.name,
    pageId,
    contentHash: { tokens: tokenContentHash(doc.tokens) },
  };
}

function describeFrame(doc: CanvasDoc, id: string) {
  const { x, y, width, height, rev, pageId } = doc.frames[id]!;
  const node = doc.nodes[id]!;
  return { id, name: node.name, pageId, x, y, width, height, rev, layers: subtreeIds(doc.nodes, id).length - 1, hidden: Boolean(node.hidden), locked: Boolean(node.locked) };
}

function describePages(doc: CanvasDoc, openPageId: string) {
  return doc.pages.map(({ id, name, frameIds }) => ({ id, name, frames: frameIds.length, open: id === openPageId }));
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
      throw new ToolError("invalid_args", "expectedRev must be a non-negative integer or {artboardId: rev}", { path: "expectedRev", expectedRev: expected });
    }
    if (touched.length > 1) throw new ToolError("invalid_args", "expectedRev must be {artboardId: rev} when the ops touch several artboards", { path: "expectedRev", frames: touched, hint: "Pass a map of { [artboardId]: rev } for every touched artboard." });
    pin.frame ??= touched[0];
    wanted = pin.frame ? { [pin.frame]: expected } : {};
  } else if (typeOf(expected) === "object") {
    wanted = expected as Record<string, unknown>;
    for (const [id, rev] of Object.entries(wanted)) {
      if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0) {
        throw new ToolError("invalid_args", `expectedRev.${id} must be a non-negative integer`, { path: `expectedRev.${id}`, frameId: id, expectedRev: rev });
      }
    }
  } else {
    throw new ToolError("invalid_args", "expectedRev must be a number or {artboardId: rev}", { path: "expectedRev" });
  }
  const current: Record<string, number | null> = {};
  for (const [id, rev] of Object.entries(wanted)) {
    const now = isId(id) ? doc.frames[id]?.rev ?? null : null;
    if (now !== rev) current[id] = now;
  }
  if (Object.keys(current).length > 0) {
    throw new ToolError("conflict", "The artboard changed since you read it. Read it again, then patch. Nothing was applied", {
      currentRev: current,
      hint: "Re-read the affected artboards and retry with the updated expectedRev values from details.currentRev.",
    });
  }
  const missing = touched.filter((id) => !Object.hasOwn(wanted, id));
  if (missing.length > 0) {
    throw new ToolError("invalid_args", "expectedRev must name every artboard the ops touch", { path: "expectedRev", missing, hint: `Include revisions for: ${missing.join(", ")}.` });
  }
}

function checkTokenHash(doc: CanvasDoc, expected: unknown): void {
  if (expected === undefined || expected === null) return;
  const current = tokenContentHash(doc.tokens);
  if (expected !== current) {
    throw new ToolError("conflict", "Design tokens changed since you read them. Read list_tokens again before writing. Nothing was applied", {
      currentTokenHash: current,
      hint: "Call list_tokens and retry with the latest contentHash.tokens value.",
    });
  }
}

async function patch(host: McpHost, wanted: readonly LayerPatchOp[], expectedRev: unknown, label: string) {
  validateOps(wanted);
  const before = host.getDoc();
  const { ops, ids } = ownIds(host, wanted);
  const direct = framesTouchedBy(before, ops);
  checkRev(before, direct, expectedRev, host.pin);
  try {
    const result = applyLayerPatches(before, ops, {
      parseTailwindHtml: (html, options) => importHtml(html, options),
      ...(host.newId ? { newId: (prefix: string, index: number, of?: string) => host.newId!(prefix, index, of) } : {}),
    });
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

const INHERITED_SET = new Set(INHERITED);

/** Computes effective cascaded styles by walking top-down from the frame root, applying tag baselines and resolving `inherit`. */
function computedStylesFor(doc: CanvasDoc, id: string): Record<string, string> {
  const path = [...ancestorsOf(doc, id).reverse(), doc.nodes[id]!];
  let parentComputed: Record<string, string> = { ...ROOT_STYLES };
  let current: Record<string, string> = { ...ROOT_STYLES };

  for (const step of path) {
    const inherited: Record<string, string> = {};
    for (const prop of INHERITED) {
      if (parentComputed[prop] !== undefined) inherited[prop] = parentComputed[prop]!;
    }
    const base = baselineFor(step.tag);
    const frame = doc.frames[step.id];
    const frameBox: Record<string, string> = frame ? { width: `${frame.width}px`, height: `${frame.height}px` } : {};
    const own = resolveStyleTokens(effectiveStyles(step), doc.tokens);
    const next: Record<string, string> = { ...inherited };

    const applyEntry = (prop: string, rawVal: string) => {
      if (prop === "font" && rawVal.trim().toLowerCase() === "inherit") {
        for (const fontProp of ["font-family", "font-size", "font-weight", "font-style", "line-height"]) {
          if (parentComputed[fontProp] !== undefined) next[fontProp] = parentComputed[fontProp]!;
        }
        return;
      }
      if (rawVal.trim().toLowerCase() === "inherit") {
        if (parentComputed[prop] !== undefined) next[prop] = parentComputed[prop]!;
        else if (INHERITED_SET.has(prop) && ROOT_STYLES[prop] !== undefined) next[prop] = ROOT_STYLES[prop]!;
        return;
      }
      next[prop] = rawVal;
    };

    if (step.tag === "b" || step.tag === "strong") applyEntry("font-weight", "700");
    for (const [prop, val] of Object.entries(base)) applyEntry(prop, val);
    for (const [prop, val] of Object.entries(frameBox)) applyEntry(prop, val);
    for (const [prop, val] of Object.entries(own)) applyEntry(prop, val);

    current = next;
    parentComputed = next;
  }
  return current;
}

function collectTextContent(doc: CanvasDoc, id: string): string {
  const node = doc.nodes[id];
  if (!node) return "";
  if (node.children.length === 0) return node.text ?? "";
  return node.children.map((childId) => collectTextContent(doc, childId)).filter(Boolean).join(" ").trim();
}

function styleValueMatches(actual: string | undefined, expected: string | number): boolean {
  if (actual === undefined) return false;
  const a = actual.trim().toLowerCase();
  const b = String(expected).trim().toLowerCase();
  if (a === b) return true;
  if (typeof expected === "number" && Number.isFinite(expected) && a === `${expected}px`) return true;
  const colorA = parseColor(a);
  const colorB = parseColor(b);
  if (colorA && colorB) return colorA.hex.toLowerCase() === colorB.hex.toLowerCase() && Math.abs(colorA.alpha - colorB.alpha) < 1e-4;
  return false;
}

const GENERIC_FONTS = new Set(["sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "ui-rounded", "math", "emoji", "fangsong", "-apple-system", "blinkmacsystemfont"]);
const BUILTIN_FONT_STACKS: Readonly<Record<string, string>> = {
  sans: SANS,
  mono: MONO,
  "tailwind-sans": FONTS.sans!,
  "tailwind-serif": FONTS.serif!,
  "tailwind-mono": FONTS.mono!,
};

function parseFontFamilies(value: string): string[] {
  return splitTopLevel(value, ",").map((item) => item.trim().replace(/^["']|["']$/g, "").trim()).filter(Boolean);
}

const handlers: Record<string, (host: McpHost, args: Args) => unknown> = {
  read_guide(_host, { topic }) {
    const guide = getGuide(String(topic ?? ""));
    if (!guide) {
      throw new ToolError("invalid_args", `Unknown guide topic "${String(topic)}". Valid topics: ${GUIDE_TOPICS.join(", ")}`, {
        path: "read_guide.topic",
        allowed: [...GUIDE_TOPICS],
        hint: `Call read_guide with one of: ${GUIDE_TOPICS.join(", ")}.`,
      });
    }
    return { topic: guide.topic, title: guide.title, topics: [...GUIDE_TOPICS], content: guide.content };
  },
  list_frames(host, { pageId = host.getPageId() }) {
    const doc = host.getDoc();
    const pages = pageId === "all" ? doc.pages : doc.pages.filter((page) => page.id === pageId);
    if (pages.length === 0) {
      throw new ToolError("not_found", `No page ${pageId}`, {
        pages: doc.pages.map(({ id, name }) => ({ id, name })),
        allowed: ["all", ...doc.pages.map((page) => page.id)],
      });
    }
    return {
      ...freshnessMeta(doc, pageId === "all" ? host.getPageId() : pageId),
      pages: describePages(doc, host.getPageId()),
      frames: pages.flatMap((page) => page.frameIds.map((id) => describeFrame(doc, id))),
    };
  },
  read_layers(host, { id, format = "tree", depth = 8 }) {
    const doc = host.getDoc();
    const frameId = rootOf(doc, id);
    const frame = doc.frames[frameId]!;
    const head = { ...freshnessMeta(doc, frame.pageId), id, frameId, rev: frame.rev, format };
    return format === "html" ? { ...head, html: exportInlineHtml(doc, id) } : { ...head, layer: tree(doc, id, depth) };
  },
  find_layers(host, { query = "", tag, styleFilters, frameId, limit = 50 }) {
    const doc = host.getDoc();
    if (frameId !== undefined && !(isId(frameId) && doc.frames[frameId])) throw new ToolError("not_found", `No artboard ${frameId}`, { frameId });
    const needle = String(query).trim().toLowerCase();
    const cleanTag = tag !== undefined ? String(tag).trim().toLowerCase() : "";
    const filterEntries: [string, string | number][] = styleFilters
      ? Object.entries(styleFilters as Record<string, string | number>).map(([rawKey, rawVal]) => [toKebab(rawKey), rawVal])
      : [];
    if (!needle && !cleanTag && filterEntries.length === 0) {
      throw new ToolError("invalid_args", "Provide at least one of query, tag, or styleFilters", {
        path: "find_layers",
        hint: "Specify query, tag, or non-empty styleFilters.",
      });
    }
    const frames = frameId ? [frameId] : doc.pages.flatMap((page) => page.frameIds);
    const found = frames.flatMap((frame) => subtreeIds(doc.nodes, frame).map((id) => ({ frame, node: doc.nodes[id]! })))
      .filter(({ node }) => {
        if (cleanTag && node.tag.toLowerCase() !== cleanTag) return false;
        if (needle && !`${node.name}\n${node.text ?? ""}`.toLowerCase().includes(needle)) return false;
        if (filterEntries.length > 0) {
          const styles = computedStylesFor(doc, node.id);
          for (const [prop, expected] of filterEntries) {
            if (!styleValueMatches(styles[prop], expected)) return false;
          }
        }
        return true;
      });
    const byFrame: Record<string, { frameId: string; frameName: string; rev: number; count: number }> = {};
    for (const { frame } of found) {
      const entry = byFrame[frame];
      if (entry) entry.count += 1;
      else byFrame[frame] = { frameId: frame, frameName: doc.nodes[frame]!.name, rev: doc.frames[frame]!.rev, count: 1 };
    }
    return {
      total: found.length,
      byFrame,
      layers: found.slice(0, limit).map(({ frame, node }) => ({
        id: node.id, name: node.name, tag: node.tag, ...(node.text ? { text: node.text } : {}), frameId: frame, rev: doc.frames[frame]!.rev,
        path: ancestorsOf(doc, node.id).map((item) => item.name).reverse().join(" / "),
      })),
    };
  },
  patch_layers(host, { ops, expectedRev, label }) {
    return patch(host, ops, expectedRev, label ? String(label).slice(0, 120) : "Agent edit");
  },
  import_html(host, { parentId, html, index, viewportWidth, expectedRev, label }) {
    validateImportHtmlSource(String(html), "import_html.html");
    const doc = host.getDoc();
    const isPage = doc.pages.some((page) => page.id === parentId);
    const parentFrameId = !isPage && isId(parentId) && doc.nodes[parentId] ? rootIdOf(doc, parentId) : null;
    if (!isPage && !parentFrameId) throw new ToolError("not_found", `No container layer or page ${parentId}`, { parentId });
    const width = typeof viewportWidth === "number" ? viewportWidth : parentFrameId ? doc.frames[parentFrameId]?.width : undefined;
    return patch(
      host,
      [{ op: "insert", parentId, ...(index !== undefined ? { index } : {}), node: { html }, parseTailwind: true, ...(width !== undefined ? { viewportWidth: width } : {}) } as LayerPatchOp],
      expectedRev,
      label ? String(label).slice(0, 120) : "Import HTML",
    );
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
      ...freshnessMeta(doc, host.getPageId()),
      live: host.live,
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
  read_code(host, { id, format = "react", includeNodeIds = false }) {
    const doc = host.getDoc();
    if (format === "theme-css") {
      const meta = id !== undefined ? (() => {
        const frameId = rootOf(doc, id);
        return { id, frameId, rev: doc.frames[frameId]!.rev };
      })() : {};
      return {
        ...meta,
        format,
        code: tailwindTheme(doc.tokens),
        contentHash: { tokens: tokenContentHash(doc.tokens) },
      };
    }
    if (typeof id !== "string" || !id.trim()) {
      throw new ToolError("invalid_args", "read_code.id is missing", { path: "read_code.id", field: "id", hint: "Provide an artboard or layer ID (id is optional only for format \"theme-css\")." });
    }
    const frameId = rootOf(doc, id);
    const options = { includeNodeIds: Boolean(includeNodeIds) };
    let code: string;
    switch (format) {
      case "html":
        code = exportInlineHtml(doc, id, options);
        break;
      case "html-standalone":
        code = exportStandaloneHtml(doc, id, options);
        break;
      case "react-inline":
        code = exportReactInline(doc, id, options);
        break;
      default:
        code = exportReactTailwind(doc, id, options);
        break;
    }
    return { id, frameId, rev: doc.frames[frameId]!.rev, format, includeNodeIds: Boolean(includeNodeIds), code };
  },
  list_tokens(host, { prefix, format = "json", includeUsage = false }) {
    const doc = host.getDoc();
    const cleanPrefix = typeof prefix === "string" ? prefix.trim().replace(/^\$|^--/, "") : "";
    const rawTokens = doc.tokens ?? {};
    const filteredMap: Record<string, string> = {};
    for (const [name, value] of Object.entries(rawTokens)) {
      if (!cleanPrefix || name.startsWith(cleanPrefix)) filteredMap[name] = value;
    }
    const base = {
      ...freshnessMeta(doc, host.getPageId()),
      format,
      kinds: [...TOKEN_KINDS],
      count: Object.keys(filteredMap).length,
    };
    if (format === "css") return { ...base, css: tokensToCss(filteredMap) };
    if (format === "tailwind") return { ...base, css: tailwindTheme(filteredMap) };
    const used = tokenUsage(doc.nodes, rawTokens);
    const usageDetails = includeUsage ? tokenUsageDetails(doc.nodes, rawTokens) : null;
    const tokens = listStudioTokens(filteredMap, used).map((item) => ({
      name: item.storageName,
      displayName: item.name,
      value: item.value,
      resolved: resolveTokenValue(item.value, rawTokens),
      kind: item.kind,
      ...(includeUsage ? {
        used: item.used,
        usageCount: usageDetails![item.storageName]?.count ?? 0,
        usedBy: usageDetails![item.storageName] ?? { count: 0, nodeIds: [], tokenRefs: [] },
      } : {}),
    }));
    return { ...base, tokens, map: filteredMap };
  },
  async patch_tokens(host, { ops, expectedTokenHash, label }) {
    const validatedOps = validateTokenOps(ops);
    const before = host.getDoc();
    checkTokenHash(before, expectedTokenHash);
    let mutation: ReturnType<typeof patchTokenOps>;
    try {
      mutation = patchTokenOps(before.tokens, before.nodes, validatedOps);
    } catch (error) {
      if (error instanceof TokenPatchError) {
        throw new ToolError(error.code, `${error.message}. Nothing was applied`, {
          path: `patch_tokens.ops[${error.opIndex}]`,
          opIndex: error.opIndex,
          ...(error.details ?? {}),
        });
      }
      throw new ToolError("invalid_args", error instanceof Error ? error.message : "Invalid token patch", { path: "patch_tokens.ops" });
    }
    const edited: CanvasDoc = { ...before, tokens: mutation.tokens, nodes: mutation.nodes };
    const settled = mutation.nodes === before.nodes
      ? { doc: edited, changed: [] as string[], frames: [] as string[] }
      : settle(before, edited);
    const commitLabel = label ? String(label).slice(0, 120) : "Patch tokens";
    await host.commit({ doc: settled.doc, dropped: [], created: [], changed: settled.changed, frames: settled.frames }, commitLabel, []);
    const doc = settled.doc;
    return {
      applied: validatedOps.length,
      created: mutation.created,
      updated: mutation.updated,
      renamed: mutation.renamed,
      deleted: mutation.deleted,
      replaced: mutation.replaced,
      updatedNodes: settled.changed,
      frames: settled.frames,
      rev: Object.fromEntries(settled.frames.map((id) => [id, doc.frames[id]!.rev])),
      count: Object.keys(doc.tokens ?? {}).length,
      contentHash: { tokens: tokenContentHash(doc.tokens) },
      tokens: doc.tokens ?? {},
    };
  },
  read_styles(host, { ids, properties }) {
    const doc = host.getDoc();
    const filter = Array.isArray(properties) ? new Set((properties as string[]).map((prop) => toKebab(prop))) : null;
    const styles: Record<string, Record<string, string>> = {};
    const notFound: string[] = [];
    const revByFrame: Record<string, number> = {};
    const seen = new Set<string>();
    for (const id of ids as string[]) {
      if (seen.has(id)) continue;
      seen.add(id);
      const frameId = isId(id) && doc.nodes[id] ? rootIdOf(doc, id) : null;
      if (!frameId) {
        notFound.push(id);
        continue;
      }
      revByFrame[frameId] = doc.frames[frameId]!.rev;
      const computed = computedStylesFor(doc, id);
      styles[id] = filter
        ? Object.fromEntries(Object.entries(computed).filter(([key]) => filter.has(key)))
        : computed;
    }
    return { styles, notFound, revByFrame };
  },
  measure_layers(host, { ids }) {
    const doc = host.getDoc();
    const notFound: string[] = [];
    const found: { id: string; frameId: string }[] = [];
    const seen = new Set<string>();
    for (const id of ids as string[]) {
      if (seen.has(id)) continue;
      seen.add(id);
      const frameId = isId(id) && doc.nodes[id] ? rootIdOf(doc, id) : null;
      if (!frameId) notFound.push(id);
      else found.push({ id, frameId });
    }
    const measurements = new Map<string, ReturnType<typeof measureFrameLayout>>();
    for (const { frameId } of found) {
      if (!measurements.has(frameId)) measurements.set(frameId, measureFrameLayout(doc, frameId));
    }
    const nodes = found.map(({ id, frameId }) => {
      const node = doc.nodes[id]!;
      const frame = doc.frames[frameId]!;
      const layout = measurements.get(frameId)!;
      const rect = layout.rects.get(id) ?? null;
      return {
        id,
        frameId,
        pageId: frame.pageId,
        rev: frame.rev,
        tag: node.tag,
        name: node.name,
        parentId: node.parentId,
        path: ancestorsOf(doc, id).map((item) => item.name).reverse().join(" / "),
        childCount: node.children.length,
        children: [...node.children],
        textContent: collectTextContent(doc, id),
        ...(node.text !== undefined ? { text: node.text } : {}),
        hidden: Boolean(node.hidden),
        locked: Boolean(node.locked),
        bounds: rect,
        canvasBounds: rect ? { x: frame.x + rect.x, y: frame.y + rect.y, width: rect.width, height: rect.height } : null,
        measured: layout.measured,
        component: Boolean(node.component),
        instanceOf: node.instanceOf ?? null,
        sourceId: node.sourceId ?? null,
        overrides: node.overrides ? [...node.overrides] : [],
        linkToArtboardId: node.linkToArtboardId ?? null,
        transition: node.linkToArtboardId ? (node.transition ?? "instant") : null,
        styles: resolveStyleTokens(effectiveStyles(node), doc.tokens),
        rawStyles: node.styles,
        attrs: node.attrs,
      };
    });
    const measured = found.length > 0 && [...measurements.values()].every((m) => m.measured);
    return { nodes, notFound, measured };
  },
  list_fonts(host, { familyNames }) {
    const doc = host.getDoc();
    const documentUsage = new Map<string, { family: string; count: number; nodeIds: string[] }>();
    for (const node of Object.values(doc.nodes)) {
      const resolved = resolveStyleTokens(node.styles, doc.tokens);
      const font = resolved["font-family"];
      if (!font) continue;
      for (const family of parseFontFamilies(font)) {
        const key = family.toLowerCase();
        const entry = documentUsage.get(key) ?? { family, count: 0, nodeIds: [] };
        entry.count += 1;
        if (entry.nodeIds.length < 25) entry.nodeIds.push(node.id);
        documentUsage.set(key, entry);
      }
    }
    const fontTokens: { name: string; value: string; resolved: string | null }[] = [];
    for (const token of listStudioTokens(doc.tokens)) {
      if (token.kind !== "Font") continue;
      const resolved = resolveTokenValue(token.value, doc.tokens);
      fontTokens.push({ name: token.storageName, value: token.value, resolved });
      if (resolved) {
        for (const family of parseFontFamilies(resolved)) {
          const key = family.toLowerCase();
          if (!documentUsage.has(key)) documentUsage.set(key, { family, count: 0, nodeIds: [] });
        }
      }
    }

    const loadedFonts = new Set<string>();
    const hasDocumentFonts = typeof document !== "undefined" && typeof document.fonts !== "undefined" && document.fonts !== null;
    if (hasDocumentFonts) {
      try {
        for (const face of document.fonts as Iterable<{ family?: string; status?: string }>) {
          if (face.family && (!face.status || face.status === "loaded")) {
            loadedFonts.add(face.family.replace(/^["']|["']$/g, "").trim().toLowerCase());
          }
        }
      } catch {
        // Ignore non-iterable mock font sets in headless environments.
      }
    }

    const builtinNames = new Set<string>();
    for (const [alias, stack] of Object.entries(BUILTIN_FONT_STACKS)) {
      builtinNames.add(alias.toLowerCase());
      for (const fam of parseFontFamilies(stack)) builtinNames.add(fam.toLowerCase());
    }

    const requested: { family: string; available: boolean; source: "loaded" | "builtin" | "missing" }[] = [];
    const missing: string[] = [];
    const checkList: string[] = Array.isArray(familyNames) ? familyNames : [];
    for (const raw of checkList) {
      const family = raw.trim().replace(/^["']|["']$/g, "");
      if (!family) continue;
      const key = family.toLowerCase();
      let available = false;
      let source: "loaded" | "builtin" | "missing" = "missing";
      if (GENERIC_FONTS.has(key) || builtinNames.has(key)) {
        available = true;
        source = "builtin";
      } else if (loadedFonts.has(key)) {
        available = true;
        source = "loaded";
      }
      if (!available && !missing.includes(family)) missing.push(family);
      requested.push({ family, available, source });
    }

    return {
      runtimeFontsAvailable: hasDocumentFonts,
      loadedFamilies: [...loadedFonts].sort(),
      builtinStacks: BUILTIN_FONT_STACKS,
      documentFamilies: [...documentUsage.values()].sort((a, b) => b.count - a.count || a.family.localeCompare(b.family)),
      fontTokens,
      ...(checkList.length > 0 ? { requested } : {}),
      missing,
    };
  },
  async patch_pages(host, { ops, expectedRev, label }) {
    validatePageOps(ops);
    const before = host.getDoc();
    let current = before;
    const createdPageIds: string[] = [];
    const renamedPageIds: string[] = [];
    const deletedPageIds: string[] = [];
    const deletedFrames: string[] = [];
    const touchedDirect = new Set<string>();
    const changedSet = new Set<string>();
    const framesSet = new Set<string>();

    (ops as Record<string, any>[]).forEach((op, opIndex) => {
      switch (op.op) {
        case "create": {
          const added = addPage(current, op.name, op.index);
          current = added.doc;
          createdPageIds.push(added.pageId);
          break;
        }
        case "rename": {
          try {
            const res = updatePages(current, [{ pageId: op.pageId, name: op.name }]);
            current = res.doc;
            for (const id of res.updated) if (!renamedPageIds.includes(id)) renamedPageIds.push(id);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Invalid page rename";
            const code = /^No page /i.test(message) ? "not_found" : "invalid_args";
            throw new ToolError(code, `${message}. Nothing was applied`, {
              path: `patch_pages.ops[${opIndex}]`,
              opIndex,
              allowed: current.pages.map((p) => p.id),
            });
          }
          break;
        }
        case "reorder": {
          try {
            current = arrangePages(current, op.pageIds as string[]);
          } catch (error) {
            throw new ToolError("invalid_args", `${error instanceof Error ? error.message : "Invalid page order"}. Nothing was applied`, {
              path: `patch_pages.ops[${opIndex}].pageIds`,
              opIndex,
              allowed: current.pages.map((p) => p.id),
              hint: "Provide every existing page ID exactly once in the desired order.",
            });
          }
          break;
        }
        case "delete": {
          const page = current.pages.find((item) => item.id === op.pageId);
          if (!page) {
            throw new ToolError("not_found", `No page ${op.pageId}. Nothing was applied`, {
              path: `patch_pages.ops[${opIndex}].pageId`,
              opIndex,
              allowed: current.pages.map((p) => p.id),
            });
          }
          if (current.pages.length < 2) {
            throw new ToolError("invalid_target", "Cannot delete the last remaining page. Nothing was applied", {
              path: `patch_pages.ops[${opIndex}].pageId`,
              opIndex,
              pageId: op.pageId,
              pageCount: current.pages.length,
              hint: "Create another page before deleting this one.",
            });
          }
          if (page.frameIds.length > 0 && op.force !== true) {
            throw new ToolError("invalid_target", `Page ${op.pageId} contains ${page.frameIds.length} artboard(s). Pass force: true to delete a non-empty page. Nothing was applied`, {
              path: `patch_pages.ops[${opIndex}].force`,
              opIndex,
              pageId: op.pageId,
              frameCount: page.frameIds.length,
              hint: "Empty the page first or pass force: true on the delete op.",
            });
          }
          for (const frameId of page.frameIds) if (before.frames[frameId]) touchedDirect.add(frameId);
          const del = deletePageWithResult(current, op.pageId, { force: Boolean(op.force) });
          current = del.doc;
          deletedPageIds.push(op.pageId);
          deletedFrames.push(...del.deletedFrames);
          for (const id of del.changed) changedSet.add(id);
          for (const id of del.frames) framesSet.add(id);
          break;
        }
      }
    });

    const allTouchedBefore = new Set<string>(touchedDirect);
    for (const id of framesSet) if (before.frames[id]) allTouchedBefore.add(id);
    if (expectedRev !== undefined && expectedRev !== null) {
      if (typeof expectedRev === "number" && allTouchedBefore.size === 0) {
        throw new ToolError("invalid_args", "Numeric expectedRev requires page ops that touch an artboard; omit expectedRev or pass {artboardId: rev}", {
          path: "patch_pages.expectedRev",
          hint: "Omit expectedRev for metadata-only page ops or pass { [artboardId]: rev }.",
        });
      }
      checkRev(before, [...allTouchedBefore], expectedRev, host.pin);
    }

    const liveFrames = [...framesSet].filter((id) => current.frames[id]);
    const liveChanged = [...changedSet].filter((id) => current.nodes[id]);
    if (current !== before) {
      await host.commit(
        { doc: current, dropped: [], created: [], changed: liveChanged, frames: liveFrames },
        label ? String(label).slice(0, 120) : "Patch pages",
        isPlainObject(expectedRev) ? Object.keys(expectedRev) : [],
      );
    }
    return {
      applied: ops.length,
      createdPageIds,
      renamedPageIds,
      deletedPageIds,
      deletedFrames,
      changed: liveChanged,
      frames: liveFrames,
      rev: Object.fromEntries(liveFrames.map((id) => [id, current.frames[id]!.rev])),
      pages: describePages(current, host.getPageId()),
    };
  },
  async comments(host, { action = "list", commentId, id, body, author = "Agent", pageId, includeResolved = false }) {
    if (action === "list") return { comments: visibleComments(host.getDoc(), pageId).filter((comment) => includeResolved || !comment.resolved).map(describeComment) };
    if (action === "add" || action === "reply") {
      if (!String(body ?? "").trim()) throw new ToolError("invalid_args", "body is missing", { path: "comments.body", field: "body" });
    }
    if (action === "add") {
      if (!String(id ?? "").trim()) throw new ToolError("invalid_args", "id is missing", { path: "comments.id", field: "id" });
      const frameId = rootOf(host.getDoc(), id);
      return { comment: describeComment(await host.comment({ pageId: host.getDoc().frames[frameId]!.pageId, nodeId: id }, author, body)) };
    }
    if (!String(commentId ?? "").trim()) throw new ToolError("invalid_args", "commentId is missing", { path: "comments.commentId", field: "commentId" });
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
      if (!tool) {
        const known = TOOLS.map((item) => item.name);
        throw new ToolError("unknown_tool", `No tool ${name}. Known: ${known.join(", ")}`, { allowed: known });
      }
      const input = args === undefined ? {} : args;
      check(tool.inputSchema, input, bare);
      const work = async (on: McpHost = host) => handlers[bare]!(on, input as Args);
      const writes = !tool.readOnly && (bare !== "comments" || ((input as Args).action ?? "list") !== "list");
      const { expectedRev, expectedTokenHash } = input as Args;
      const isNamed = (value: unknown) => value !== undefined && value !== null;
      const guard: Guard = isNamed(expectedRev) ? "artboards" : isNamed(expectedTokenHash) ? "tokens" : null;
      return host.exclusive ? host.exclusive(writes, work, guard) : work();
    },
  };
}

type Content = { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string };
export interface CallResult {
  readonly content: readonly Content[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

function safeCloneDetails(details: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  if (!details) return undefined;
  try {
    return JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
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
    const details = error instanceof ToolError ? safeCloneDetails(error.details) : undefined;
    const failure: Record<string, unknown> = {
      ...(details ?? {}),
      error: error instanceof ToolError ? error.code : "tool_failed",
      message: error instanceof Error ? error.message : String(error),
      ...(details ? { details } : {}),
    };
    return { content: [{ type: "text", text: JSON.stringify(failure) }], structuredContent: failure, isError: true };
  }
}
