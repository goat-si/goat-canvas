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
import type { CanvasComment, CanvasDoc, LayerPatchOp, PatchResult } from "../core/types.ts";
import { holdsContent, layersIn, matchLayers } from "../core/find.ts";
import { type Box, type Picture, pictureKeys, type PictureRequest } from "../core/picture.ts";
import { brokenLocks } from "../core/locks.ts";
import type { LoosePatchOp } from "../core/types.ts";
import type { WorkingMark, WorkingMarks } from "../state/working.ts";
import { measureFrameLayout } from "../renderer/snapshot.ts";
import { asManyAsFit, DEFAULT_CHARS, firstThatFits, sizeOf } from "./budget.ts";
import { getGuide, GUIDE_TOPICS } from "./guides.ts";
import { arrangeOps, listComponents, readAsset } from "./parts.ts";
import { foundLayers, listFrames, listPages, readBrief, readOutline, readSelection } from "./reading.ts";
import { NAMESPACE, type Schema, TOOLS } from "./schemas.ts";

export type ScreenshotScale = 1 | 2 | 3;

/** What a caller has named as read: the revisions of artboards, or the whole list of design tokens. null if nothing. */
export type Guard = "artboards" | "tokens" | null;

/** What the tools need from the place they run in: the open app, or a document file. */
export interface McpHost {
  /** True when a person has the canvas open, so that there is a selection. */
  readonly live: boolean;
  getDoc(): CanvasDoc;
  /** Shows a person where agents are at work. null where nobody looks on. */
  readonly working: Pick<WorkingMarks, "mark" | "clear"> | null;
  /** Draws parts, smaller pictures and sheets. */
  picture(request: PictureRequest): Promise<Picture>;
  getPageId(): string;
  getSelection(): readonly string[];
  /**
   * IDs for new layers, for a document that others change too. A host that runs a call again gives the same ones again: `index` is the
   * operation, `of` the layer that is copied, or the ID that the caller has chosen. One operation can copy the same layer several times.
   */
  newId?(prefix: string, index: number, of?: string): string;
  /**
   * What stays the same when the call runs again: the artboard that an `expectedRev` without a name was first meant for, the IDs of
   * the layers that the caller has named, and the layers that `find` has led to, by operation.
   */
  readonly pin?: { frame?: string; ids?: Record<string, string>; found?: Record<string, string> };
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

const NEEDS: Readonly<Record<string, readonly (readonly [field: string, type: "text" | "string" | "object"])[]>> = {
  insert: [["parentId", "text"], ["node", "object"]], replace: [["node", "object"]], update_style: [["styles", "object"]], update_text: [["text", "string"]],
  update_attrs: [["attrs", "object"]], rename: [["name", "string"]], instantiate_component: [["parentId", "text"]], move: [["parentId", "text"]],
};
const OPS = new Set(["insert", "update", "replace", "arrange", "update_style", "update_text", "update_attrs", "rename", "toggle", "move", "duplicate", "delete", "create_component", "instantiate_component", "detach_instance", "set_link", "reset_overrides"]);

function validateOps(ops: readonly Record<string, unknown>[]): void {
  const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  ops.forEach((raw, opIndex) => {
    const op = raw.op as string;
    const requireField = (field: string, ok: boolean, expected: string) => {
      if (!ok) {
        throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}] (${op}): ${field} must be ${expected}`, {
          path: `patch_layers.ops[${opIndex}].${field}`,
          opIndex,
          op,
          field,
          expected,
        });
      }
    };
    if (!OPS.has(op)) throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}].op is unknown`, { path: `patch_layers.ops[${opIndex}].op`, opIndex, op });
    if (op !== "insert" && raw.find === undefined && raw.nodeIds === undefined && !(op === "arrange" && nonEmpty(raw.parentId))) requireField("nodeId", nonEmpty(raw.nodeId), "a non-empty string. Or use find or nodeIds");
    if (raw.old !== undefined) requireField("old", nonEmpty(raw.old) && typeof raw.text === "string" && (op === "update" || op === "update_text"), "a part of the old text, with text as its new words");
    for (const [field, type] of NEEDS[op] ?? []) {
      if (op === "insert" && field === "parentId" && raw.find !== undefined) continue;
      if (type === "object") requireField(field, isPlainObject(raw[field]), "an object");
      else if (type === "string") requireField(field, typeof raw[field] === "string", "a string");
      else requireField(field, nonEmpty(raw[field]), "a non-empty string");
    }
    if (op === "toggle") requireField("hidden|locked", typeof raw.hidden === "boolean" || typeof raw.locked === "boolean", "at least one boolean (hidden or locked)");
    if (op === "set_link") requireField("linkToArtboardId", raw.linkToArtboardId === null || nonEmpty(raw.linkToArtboardId), "an artboard ID or null");
    if (op === "insert" && raw.parseTailwind === true && isPlainObject(raw.node) && typeof raw.node.html === "string") validateImportHtmlSource(raw.node.html, `patch_layers.ops[${opIndex}].node.html`);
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
 * `find` is looked up again when a call runs again on a newer document. If it leads to another layer by then, the call would change one that
 * nobody has meant. With `all` it means whatever fits.
 */
function keepTargets(host: McpHost, doc: CanvasDoc, ops: readonly LoosePatchOp[], { found = [] }: PatchResult): void {
  if (!host.pin) return;
  const now = Object.fromEntries(found.flatMap(({ op, ids }) => (ops[op]?.all ? [] : [[op, ids[0]!]])));
  for (const [op, id] of Object.entries(host.pin.found ?? {})) {
    if (now[op] === id) continue;
    const roots = [id, now[op]].flatMap((item) => (item && doc.nodes[item] ? rootIdOf(doc, item) ?? [] : []));
    throw new ToolError("conflict", `op ${op}: find leads to another layer now, because someone else has changed the artboard at the same time. Read it again, then patch. Nothing was applied`, {
      opIndex: Number(op), currentRev: Object.fromEntries(roots.map((root) => [root, doc.frames[root]?.rev ?? null])),
    });
  }
  host.pin.found = now;
}

/** Artboards that a batch needs and does not change: where its links lead, and where the layers are that it has found or copied. */
function framesUsed(doc: CanvasDoc, ops: readonly LoosePatchOp[], { found = [], copies = [] }: PatchResult): string[] {
  const layers = [...ops.map((op) => op.linkToArtboardId), ...found.flatMap(({ ids }) => ids), ...copies.flatMap(({ ids }) => [...ids.keys()].slice(0, 1))];
  return layers.flatMap((id) => (isId(id) && doc.nodes[id] ? rootIdOf(doc, id) ?? [] : []));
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
    throw new ToolError("invalid_args", "expectedRev must name every artboard the ops touch", {
      path: "expectedRev", missing: missing.slice(0, 20), currentRev: Object.fromEntries(missing.slice(0, 20).map((id) => [id, doc.frames[id]!.rev])),
      hint: "Add these to expectedRev if nothing in them can surprise you. Otherwise read them first.",
    });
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

/** Copies with more layers than this only tell how many there are, unless the caller asks for the IDs. */
const SHORT_COPY = 30;
/** Of more operations with `find` than this, an answer shows the first ones. */
const MANY = 20;

const MAKES: ReadonlySet<unknown> = new Set(["insert", "replace", "duplicate", "instantiate_component"]);

/** What the next edit needs to know about the layers that `find` and `duplicate` have led to. */
function receipts(before: CanvasDoc, ops: readonly LoosePatchOp[], { doc, found = [], copies = [], notes = [] }: PatchResult) {
  const shown = (op: number, ids: readonly string[], similar: number | undefined) => {
    const [id] = ids as [string];
    const at = doc.nodes[id] ? doc : before;
    const names = ids.length === 1 && at.nodes[id] ? { name: at.nodes[id].name.slice(0, 60), in: at.nodes[rootIdOf(at, id)!]!.name.slice(0, 60) } : {};
    return {
      op, ...(ids.length === 1 ? { id, ...names, ...(at === doc ? {} : { removed: true }) } : { ids: ids.slice(0, MANY), total: ids.length }),
      ...(similar ? { similar, hint: "similar layers have the words only as a part of their name or text and were left out" } : {}),
    };
  };
  const isCopy = (op: number) => ops[op]?.op === "duplicate" || ops[op]?.op === "instantiate_component";
  const wanted = copies.filter(({ op, ids }) => isCopy(op) && (ids.size <= SHORT_COPY || ops[op]?.copiedIds === true))
    .map(({ op, ids }) => ({ op, ids: Object.fromEntries([...ids].filter(([, copy]) => doc.nodes[copy])) }));
  return {
    ...(found.length > 0 ? { found: found.slice(0, MANY).map(({ op, ids, similar }) => shown(op, ids, similar)), ...(found.length > MANY ? { foundTotal: found.length } : {}) } : {}),
    // One copy is a plain map. Several can have the same originals.
    ...(wanted.length === 1 ? { copiedIds: wanted[0]!.ids } : wanted.length > 1 ? { copiedIds: wanted } : {}),
    ...(notes.length > 0 ? { notes: notes.slice(0, MANY), ...(notes.length > MANY ? { notesTotal: notes.length } : {}) } : {}),
  };
}

const OVERRIDES = new Set(TOOLS.filter((tool) => tool.inputSchema.properties?.overrideLocked).map((tool) => tool.name));
/** A lock keeps agents out. Whoever means it unlocks the layer in the same call, or says so. Not every tool can do that. */
function refuseLocked(doc: CanvasDoc, locked: readonly string[], tool: string): void {
  if (locked.length === 0) return;
  const names = locked.slice(0, 5).map((id) => `"${doc.nodes[id]!.name.slice(0, 40)}"`).join(", ");
  const unlock = '{op: "toggle", locked: false}';
  const way = OVERRIDES.has(tool) ? `pass overrideLocked: true${tool === "patch_layers" ? `, or unlock it first with ${unlock}` : ""}` : `unlock it first with patch_layers and ${unlock}`;
  throw new ToolError("layer_locked", `${names}${locked.length > 5 ? ` and ${locked.length - 5} more` : ""} ${locked.length === 1 ? "is" : "are"} locked. Nothing was applied`, {
    path: OVERRIDES.has(tool) ? `${tool}.ops` : tool, locked: locked.slice(0, 10), total: locked.length, hint: `A person may have locked it on purpose. If you are meant to change it, ${way}`,
  });
}

interface PatchRules {
  /** The tool that was called. */
  readonly tool: string;
  /** HTML may refer to layers of the document. */
  readonly references?: boolean;
  readonly overrideLocked?: boolean;
}

async function patch(host: McpHost, ops: readonly (LayerPatchOp | LoosePatchOp)[], expectedRev: unknown, label: string, { tool, references = false, overrideLocked = false }: PatchRules) {
  validateOps(ops as unknown as readonly Record<string, unknown>[]);
  const before = host.getDoc();
  const earlier = host.pin?.ids ?? {};
  const direct = framesTouchedBy(before, ops);
  checkRev(before, direct, expectedRev, host.pin);
  try {
    const result = applyLayerPatches(before, ops, {
      parseTailwindHtml: (html, options) => importHtml(html, options), references,
      ...(host.newId ? {
        newId: (prefix: string, source: string | undefined, index: number) => host.newId!(prefix, index, source),
        // A call that runs again goes on with the same IDs, also if its own layers are there by now.
        ownId: (wanted: string, index: number, isTaken: boolean) => (Object.hasOwn(earlier, wanted) ? earlier[wanted]! : isTaken ? null : host.newId!(startOf(wanted), index, wanted)),
      } : {}),
    });
    const { doc, created, changed, dropped, frames } = result;
    const ids = host.newId ? Object.fromEntries(result.ids ?? []) : {};
    keepTargets(host, before, ops, result);
    if (host.pin) host.pin.ids = ids;
    // The operands include deleted artboards and unchanged masters. Propagation can
    // also change an existing artboard that wasn't named anywhere in the request.
    const indirect = [...frames, ...Object.keys(before.frames).filter((id) => !doc.frames[id])].filter((id) => before.frames[id] && !direct.includes(id));
    if (indirect.length) checkRev(before, [...direct, ...indirect], expectedRev, host.pin);
    if (!overrideLocked) refuseLocked(before, brokenLocks(before, doc, result), tool);
    await host.commit(result, label, [...new Set([...direct, ...framesUsed(before, ops, result), ...(isPlainObject(expectedRev) ? Object.keys(expectedRev) : [])])]);
    return {
      applied: ops.length, created, createdIds: created, ...(Object.keys(ids).length > 0 ? { ids } : {}), ...(changed.length > MANY ? { changedTotal: changed.length } : { changed }), dropped: dropped.slice(0, MANY), ...(dropped.length > MANY ? { droppedTotal: dropped.length } : {}), frames, ...receipts(before, ops as readonly LoosePatchOp[], result),
      rev: Object.fromEntries(frames.map((id) => [id, doc.frames[id]!.rev])),
      summary: `Applied ${ops.length} op${ops.length === 1 ? "" : "s"} (${created.length} created, ${dropped.length} dropped)`,
    };
  } catch (error) {
    if (error instanceof PatchError) {
      const op = ops[error.index] as LoosePatchOp | undefined;
      const meant = [error.details?.id, typeof op?.find === "string" ? op.find : op?.find?.in];
      const hint = error.code === "not_found" ? [...new Set(meant)].map((id) => hintFor(before, id)).join("") : "";
      throw new ToolError(error.code, `${error.message}${hint}. Nothing was applied`, { opIndex: error.index, ...error.details });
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

const describeMarks = (marks: readonly WorkingMark[]) => marks.map(({ id, label, until }) => ({ id, ...(label ? { label } : {}), msLeft: Math.max(0, until - Date.now()) }));

/** How many artboards one sheet can show so that they can still be told apart. */
const MAX_SHEET = 32;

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
  list_frames(host, { pageId = host.getPageId(), cursor, full }) {
    const doc = host.getDoc();
    const pages = pageId === "all" ? doc.pages : doc.pages.filter((page) => page.id === pageId);
    if (pages.length === 0) {
      throw new ToolError("not_found", `No page ${pageId}`, {
        pages: doc.pages.map(({ id, name }) => ({ id, name })),
        allowed: ["all", ...doc.pages.map((page) => page.id)],
      });
    }
    const head = { ...freshnessMeta(doc, pageId === "all" ? host.getPageId() : pageId), ...listPages(doc, host.getPageId(), full === true) };
    return listFrames(doc, head, pages.flatMap((page) => page.frameIds), pages.length > 1, (id) => describeFrame(doc, id), cursor, full === true);
  },
  read_layers(host, { id, format, depth, styles, drawings, cursor, maxChars }) {
    const doc = host.getDoc();
    const page = doc.pages.find((item) => item.id === id);
    const given = { ...(depth !== undefined ? { depth } : {}), ...(styles ? { styles } : {}), ...(drawings ? { drawings } : {}), ...(cursor !== undefined ? { cursor } : {}), ...(maxChars !== undefined ? { maxChars } : {}) };
    if (page) {
      if (format !== undefined && format !== "outline") throw new ToolError("invalid_args", `A page can only be read as an outline, not as ${format}`, { path: "read_layers.format", allowed: ["outline"] });
      return readOutline(doc, { ...freshnessMeta(doc, page.id), id }, page.frameIds, given);
    }
    const frameId = rootOf(doc, id);
    const frame = doc.frames[frameId]!;
    const head = { ...freshnessMeta(doc, frame.pageId), id, frameId, rev: frame.rev };
    if (format === "html") return { ...head, format, html: exportInlineHtml(doc, id) };
    if (format === "brief") return readBrief(doc, head, id, maxChars);
    const isPlain = styles === undefined && drawings === undefined && cursor === undefined && maxChars === undefined;
    if (format === "tree" || (format === undefined && isPlain && depth !== undefined)) return { ...head, format: "tree", layer: tree(doc, id, depth ?? 8) };
    if (format === undefined && isPlain) {
      // A small layer comes as it always did. For a large one the same words are only a name for everything inside.
      const whole = { ...head, format: "tree", layer: tree(doc, id, 8) };
      if (sizeOf(whole) <= DEFAULT_CHARS) return whole;
      // Code that goes through `layer` still finds the layer itself and what is directly inside, with childCount where it ends.
      const children = doc.nodes[id]!.children.map((child) => {
        const { styles: _styles, attrs: _attrs, overrides: _overrides, ...rest } = tree(doc, child, 0);
        return rest;
      });
      const { childCount, ...own } = tree(doc, id, 0);
      const layer = sizeOf(children) <= DEFAULT_CHARS / 4 ? { ...own, children } : { ...own, childCount };
      return readOutline(doc, { ...head, layer: sizeOf(layer) <= DEFAULT_CHARS / 2 ? layer : { id, tag: own.tag, name: own.name, childCount } }, [id], given);
    }
    return readOutline(doc, head, [id], given);
  },
  find_layers(host, { query = "", tag, like, styleFilters, frameId, limit }) {
    const doc = host.getDoc();
    if (frameId !== undefined && !(isId(frameId) && doc.frames[frameId])) throw new ToolError("not_found", `No artboard ${frameId}`, { frameId });
    if (like !== undefined) {
      rootOf(doc, like);
      if (!holdsContent(doc.nodes[like]!)) throw new ToolError("invalid_target", `Layer ${like} holds nothing that other layers could hold too`, { like });
    }
    const needle = String(query).trim().toLowerCase();
    const cleanTag = tag !== undefined ? String(tag).trim().toLowerCase() : "";
    const filterEntries: [string, string | number][] = styleFilters
      ? Object.entries(styleFilters as Record<string, string | number>).map(([rawKey, rawVal]) => [toKebab(rawKey), rawVal])
      : [];
    if (!needle && !cleanTag && !like && filterEntries.length === 0) {
      throw new ToolError("invalid_args", "Provide at least one of query, tag, like, or styleFilters", {
        path: "find_layers",
        hint: "Specify query, tag, like, or non-empty styleFilters.",
      });
    }
    const alike = like === undefined ? null : new Set(matchLayers(doc, layersIn(doc, doc.pages.flatMap((page) => page.frameIds)), { like }).map((node) => node.id));
    const frames = frameId ? [frameId] : doc.pages.flatMap((page) => page.frameIds);
    const found = frames.flatMap((frame) => subtreeIds(doc.nodes, frame).map((id) => ({ frame, node: doc.nodes[id]! })))
      .filter(({ node }) => {
        if (alike && !alike.has(node.id)) return false;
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
    return foundLayers(doc, found, needle, limit);
  },
  patch_layers(host, { ops, expectedRev, label, overrideLocked }) {
    // The caller knows what is in a layer that the batch itself makes.
    const made = new Set<unknown>();
    (ops as readonly LoosePatchOp[]).forEach((op, opIndex) => {
      // Somebody can put a row on top of a list. Counting is only safe in a list that is as the caller has read it.
      const { nth, in: where } = typeof op.find === "object" && op.find ? op.find : {};
      if (nth !== undefined && (expectedRev === undefined || expectedRev === null) && !(where?.startsWith("@") && made.has(where.slice(1).split("/", 1)[0]))) {
        throw new ToolError("invalid_args", `patch_layers.ops[${opIndex}]: find.nth needs expectedRev, so that it counts the layers you have read`, { path: "patch_layers.expectedRev", opIndex });
      }
      if (MAKES.has(op.op)) made.add(op.as);
      else made.delete(op.as);
    });
    return patch(host, ops, expectedRev, label ? String(label).slice(0, 120) : "Agent edit", { tool: "patch_layers", references: true, overrideLocked });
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
      { tool: "import_html" },
    );
  },
  create_component(host, { nodeId, expectedRev }) {
    return patch(host, [{ op: "create_component", nodeId }], expectedRev, "Create component", { tool: "create_component" });
  },
  instantiate_component(host, { nodeId, parentId, index, expectedRev }) {
    return patch(host, [{ op: "instantiate_component", nodeId, parentId, index }], expectedRev, "Create instance", { tool: "instantiate_component" });
  },
  list_components(host) {
    const doc = host.getDoc();
    return { ...freshnessMeta(doc, host.getPageId()), ...listComponents(doc) };
  },
  reset_instance_overrides(host, { nodeId, fields, expectedRev }) {
    return patch(host, [{ op: "reset_overrides", nodeId, ...(fields ? { fields } : {}) }], expectedRev, "Reset instance", { tool: "reset_instance_overrides" });
  },
  arrange_layers(host, { nodeIds, mode, gap, expectedRev }) {
    const doc = host.getDoc();
    for (const id of nodeIds) rootOf(doc, id);
    // The hand of a person passes over locked layers. An agent would take the others for lined up with them.
    const holders = new Set((nodeIds as string[]).flatMap((id) => [doc.nodes[id]!, ...ancestorsOf(doc, id)].filter((node) => node.locked).at(-1)?.id ?? []));
    refuseLocked(doc, [...holders], "arrange_layers");
    const ops = arrangeOps(doc, [...new Set(nodeIds as string[])], mode, gap);
    if (ops.length > 0) return patch(host, ops, expectedRev, "Arrange layers", { tool: "arrange_layers" });
    checkRev(doc, framesTouchedBy(doc, [{ op: "update", nodeIds }]), expectedRev);
    return { applied: 0, changed: [], summary: "Everything is already in place" };
  },
  read_asset(host, { id, format }) {
    return readAsset(host.getDoc(), id, format);
  },
  mark_working(host, { nodeIds, label, ttlMs }) {
    const doc = host.getDoc();
    for (const id of nodeIds) rootOf(doc, id);
    return { active: describeMarks(host.working?.mark(nodeIds, label, ttlMs) ?? []) };
  },
  clear_working(host, { nodeIds }) {
    return { active: describeMarks(host.working?.clear(nodeIds) ?? []) };
  },
  read_selection(host, { full }) {
    const doc = host.getDoc();
    return readSelection(doc, { ...freshnessMeta(doc, host.getPageId()), live: host.live }, host.getSelection().filter((id) => doc.nodes[id]), full === true);
  },
  async screenshot(host, { id, ids, scale = 1, maxWidth, region, pad, background, unless }) {
    const doc = host.getDoc();
    if ((id === undefined) === (ids === undefined)) throw new ToolError("invalid_args", "Give either id or ids", { path: "screenshot.id" });
    const page = doc.pages.find((item) => item.id === id);
    const wanted: string[] = ids ?? (page ? page.frameIds.filter((frame) => !doc.nodes[frame]!.hidden).slice(0, MAX_SHEET) : [id]);
    if (wanted.length === 0) throw new ToolError("screenshot_failed", `The page ${id} has no artboard to show`);
    for (const item of wanted) rootOf(doc, item);
    if (region && wanted.length > 1) throw new ToolError("invalid_args", "region goes with one artboard or layer", { path: "screenshot.region" });
    const request: PictureRequest = { ids: wanted, scale, ...(maxWidth !== undefined ? { maxWidth } : {}), ...(region ? { region: region as Box } : {}), ...(pad ? { pad } : {}), ...(background === "transparent" ? { transparent: true } : {}) };
    const keys = pictureKeys(doc, request);
    const known = new Set(typeof unless === "string" ? unless.split(".") : []);
    const isSheet = ids !== undefined || page !== undefined;
    const head = { ...(isSheet ? {} : { id }), key: keys.join(".") };
    const fresh = wanted.filter((_, i) => !known.has(keys[i]!));
    if (fresh.length === 0) return { ...head, unchanged: true };
    const isWhole = !isSheet && maxWidth === undefined && !region && !pad && !request.transparent && Number.isInteger(scale);
    try {
      if (isWhole) return { ...head, scale, mimeType: "image/png", ...(await host.screenshot(wanted[0]!, scale as 1 | 2)) };
      const { dataUrl, width, height, scale: drawn } = await host.picture({ ...request, ids: fresh });
      const left = page && page.frameIds.length > MAX_SHEET ? { truncated: true, total: page.frameIds.length, hint: `A sheet holds ${MAX_SHEET} artboards. Pass the others as ids` } : {};
      return {
        ...head, scale: Math.round(drawn * 1000) / 1000, mimeType: "image/png", dataUrl, width, height,
        ...(isSheet ? { ids: fresh, ...(fresh.length < wanted.length ? { unchangedIds: wanted.filter((item) => !fresh.includes(item)) } : {}) } : {}), ...left,
      };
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
    return firstThatFits([
      () => ({ ...base, tokens, map: filteredMap }),
      // The list says all that the map says, and the kind follows from the name.
      () => ({ ...base, map: filteredMap, truncated: true, hint: "Without resolved values and usage. Pass prefix for the full form of fewer tokens" }),
      () => asManyAsFit(Object.entries(filteredMap), (shown) => ({ ...base, map: Object.fromEntries(shown), truncated: true, hint: `${shown.length} of ${base.count} tokens. Pass prefix, such as color-` })),
    ]);
  },
  async patch_tokens(host, { ops, expectedTokenHash, label, overrideLocked }) {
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
    if (!overrideLocked) refuseLocked(before, brokenLocks(before, settled.doc, { renamedTokens: mutation.renamed }), "patch_tokens");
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
      ...(sizeOf(doc.tokens ?? {}) <= DEFAULT_CHARS / 2 ? { tokens: doc.tokens ?? {} } : { hint: "Too many tokens to repeat them here. Use list_tokens" }),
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
    return asManyAsFit(Object.entries(styles), (shown) => {
      const omitted = Object.keys(styles).slice(shown.length);
      return { styles: Object.fromEntries(shown), notFound, revByFrame, ...(omitted.length > 0 ? { truncated: true, omitted: omitted.slice(0, 100), hint: "Pass properties to read only some, or fewer ids" } : {}) };
    }, filter ? Number.POSITIVE_INFINITY : DEFAULT_CHARS);
  },
  measure_layers(host, { ids, fields }) {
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
    if (fields) return { nodes: nodes.map((node) => Object.fromEntries(Object.entries(node).filter(([key]) => key === "id" || fields.includes(key)))), notFound, measured };
    return firstThatFits([
      () => ({ nodes, notFound, measured }),
      () => asManyAsFit(nodes, (shown) => ({
        nodes: shown.map(({ id, frameId, rev, tag, name, parentId, childCount, hidden, bounds }) => ({ id, frameId, rev, tag, name, parentId, childCount, hidden, bounds })), notFound, measured,
        truncated: true, ...(shown.length < nodes.length ? { omitted: nodes.slice(shown.length).map((node) => node.id) } : {}), hint: "Places and sizes only. Pass fields, such as [\"bounds\", \"styles\"], for the others",
      })),
    ]);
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

    const answer = {
      runtimeFontsAvailable: hasDocumentFonts,
      loadedFamilies: [...loadedFonts].sort(),
      builtinStacks: BUILTIN_FONT_STACKS,
      documentFamilies: [...documentUsage.values()].sort((a, b) => b.count - a.count || a.family.localeCompare(b.family)),
      fontTokens,
      ...(checkList.length > 0 ? { requested } : {}),
      missing,
    };
    const families = answer.documentFamilies.map(({ family, count }) => ({ family, count }));
    return firstThatFits([
      () => answer,
      () => ({ ...answer, documentFamilies: families, truncated: true, hint: "Without the IDs of the layers. Find them with find_layers and styleFilters" }),
      () => ({ ...answer, loadedFamilies: answer.loadedFamilies.slice(0, 40), documentFamilies: families.slice(0, 20), truncated: true, hint: "Pass familyNames to check the ones you mean" }),
    ]);
  },
  async patch_pages(host, { ops, expectedRev, label, overrideLocked }) {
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

    if (!overrideLocked) refuseLocked(before, brokenLocks(before, current), "patch_pages");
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
      ...listPages(current, host.getPageId()),
    };
  },
  async comments(host, { action = "list", commentId, id, body, author = "Agent", pageId, includeResolved = false }) {
    if (action === "list") {
      const all = visibleComments(host.getDoc(), pageId).filter((comment) => includeResolved || !comment.resolved).map(describeComment);
      return asManyAsFit(all, (shown) => (shown.length === all.length ? { comments: shown } : { comments: shown, total: all.length, truncated: true, hint: "Pass pageId for the comments of one page, or resolve those that are done" }));
    }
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
      // A host that works on a draft hands its own one over.
      const work = async (on: McpHost = host) => handlers[bare]!(on, input as Args);
      const writes = !tool.readOnly && (bare !== "comments" || ((input as Args).action ?? "list") !== "list");
      const { expectedRev, expectedTokenHash } = input as Args;
      const isNamed = (value: unknown) => value !== undefined && value !== null;
      const guard: Guard = isNamed(expectedRev) ? "artboards" : isNamed(expectedTokenHash) ? "tokens" : null;
      const value = await (host.exclusive ? host.exclusive(writes, work, guard) : work());
      if (writes) host.working?.mark((value as { frames?: readonly string[] }).frames ?? []);
      return value;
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
      // Some clients show a model only structuredContent if there is any, and then no picture. The text says the same.
      return { content: [{ type: "image", data: (dataUrl as string).slice((dataUrl as string).indexOf(",") + 1), mimeType: "image/png" }, { type: "text", text: JSON.stringify(rest) }] };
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
