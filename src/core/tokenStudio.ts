import { parseColor } from "./color.ts";
import { rejectCssValue } from "./css.ts";
import { checkTokenLimit, replaceReferences, resolveTokenValue, sanitizeTokens, tokenAttribute, type TokenMap } from "./tokens.ts";
import type { LayerNode, StyleMap } from "./types.ts";

export const TOKEN_KINDS = ["Color", "Spacing", "Radius", "Font"] as const;
export type TokenKind = typeof TOKEN_KINDS[number];

const PREFIX: Readonly<Record<TokenKind, string>> = { Color: "color-", Spacing: "spacing-", Radius: "radius-", Font: "font-" };
const NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const LENGTH = /^(?:-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em|ch|ex|vw|vh|vmin|vmax|%|pt|pc|in|cm|mm)?|0)$/i;

export interface StudioToken {
  readonly name: string;
  readonly storageName: string;
  readonly value: string;
  readonly kind: TokenKind;
  readonly used: boolean;
}

export interface TokenDraft {
  readonly name: string;
  readonly kind: TokenKind;
  readonly value: string;
}

export interface TokenMutation {
  readonly tokens: TokenMap | undefined;
  readonly nodes?: Readonly<Record<string, LayerNode>>;
}

export const namespaceFor = (kind: TokenKind, name: string): string => name.toLowerCase().startsWith(PREFIX[kind]) ? name : `${PREFIX[kind]}${name}`;

export function kindOfToken(name: string, value: string): TokenKind {
  const lower = name.toLowerCase();
  const explicit = TOKEN_KINDS.find((kind) => lower.startsWith(PREFIX[kind]));
  if (explicit) return explicit;
  const resolved = value.trim();
  if (parseColor(resolved)) return "Color";
  if (/font|type|family|weight/i.test(lower) || /(?:serif|mono|system-ui|sans-serif|,)/i.test(resolved)) return "Font";
  if (/radius|corner|round/i.test(lower)) return "Radius";
  return LENGTH.test(resolved) ? "Spacing" : "Color";
}

export function displayName(name: string, kind = kindOfToken(name, "")): string {
  const prefix = PREFIX[kind];
  return name.toLowerCase().startsWith(prefix) ? name.slice(prefix.length) : name;
}

function cleanStorageName(name: string, kind: TokenKind): string {
  const clean = name.trim().replace(/^\$|^--/, "");
  if (!NAME.test(clean)) throw new Error("Use a name starting with a letter and containing only letters, numbers, or hyphens");
  const full = namespaceFor(kind, clean);
  if (!NAME.test(full) || !displayName(full, kind)) throw new Error("Use a shorter token name with a nonempty suffix");
  return full;
}

function canonicalValue(value: string): string {
  const clean = sanitizeTokens({ token: value }).token;
  if (!clean) throw new Error("Enter a safe CSS value");
  return clean;
}

function references(value: string): string[] {
  const names: string[] = [];
  replaceReferences(value, (name) => {
    names.push(name);
    return "$" + name;
  });
  return names;
}

export function validateTokenMap(tokens: TokenMap): string | null {
  const clean = sanitizeTokens(tokens);
  if (Object.keys(clean).length !== Object.keys(tokens).length) return "One or more tokens contains an unsafe value or name";
  for (const [name, value] of Object.entries(clean)) {
    for (const reference of references(value)) if (!Object.hasOwn(clean, reference)) return `Token “${name}” refers to missing “${reference}”`;
    if (resolveTokenValue(value, clean) === null) return `Token “${name}” is malformed or cyclic`;
  }
  return null;
}

export function listStudioTokens(tokens: TokenMap | undefined, used: ReadonlySet<string> = new Set<string>()): readonly StudioToken[] {
  return Object.entries(tokens ?? {}).map(([storageName, value]) => ({
    storageName,
    name: displayName(storageName),
    value,
    kind: kindOfToken(storageName, resolveTokenValue(value, tokens) ?? value),
    used: used.has(storageName),
  })).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.storageName.localeCompare(b.storageName));
}

export function tokenUsage(nodes: Readonly<Record<string, LayerNode>>, tokens: TokenMap | undefined): ReadonlySet<string> {
  const used = new Set<string>();
  if (!tokens || !Object.keys(tokens).length) return used;
  const visit = (value: string) => {
    if (!value.includes("$")) return;
    for (const name of references(value)) if (Object.hasOwn(tokens, name)) used.add(name);
  };
  for (const node of Object.values(nodes)) {
    for (const value of Object.values(node.styles)) visit(value);
    for (const [key, value] of Object.entries(node.attrs)) if (tokenAttribute(key)) visit(value);
  }
  for (const value of Object.values(tokens)) visit(value);
  return used;
}

export function createToken(tokens: TokenMap | undefined, draft: TokenDraft): TokenMap {
  const storageName = cleanStorageName(draft.name, draft.kind);
  const current = tokens ?? {};
  if (Object.hasOwn(current, storageName)) throw new Error(`A ${draft.kind.toLowerCase()} token named “${displayName(storageName, draft.kind)}” already exists`);
  const next = { ...current, [storageName]: canonicalValue(draft.value) };
  checkTokenLimit(next);
  const problem = validateTokenMap(next);
  if (problem) throw new Error(problem);
  return next;
}

export function updateToken(tokens: TokenMap, storageName: string, draft: Pick<TokenDraft, "value">): TokenMap {
  if (!Object.hasOwn(tokens, storageName)) throw new Error("That token no longer exists");
  const next = { ...tokens, [storageName]: canonicalValue(draft.value) };
  const problem = validateTokenMap(next);
  if (problem) throw new Error(problem);
  return next;
}

function rewrite(map: StyleMap, replace: (value: string) => string, attrs = false): StyleMap {
  let changed: Record<string, string> | undefined;
  for (const [key, value] of Object.entries(map)) {
    if (!value.includes("$") || (attrs && !tokenAttribute(key))) continue;
    const next = replace(value);
    if (next === value) continue;
    // Stored records are sanitized again on reload, before token resolution.
    const problem = rejectCssValue(next);
    if (problem) throw new Error(`Cannot rename token. The updated ${key} is ${problem}`);
    (changed ??= { ...map })[key] = next;
  }
  return changed ?? map;
}

/** Renames the token and every exact alias in styles, attributes, and other token values. */
export function renameToken(tokens: TokenMap, nodes: Readonly<Record<string, LayerNode>>, from: string, draft: Pick<TokenDraft, "name" | "kind">): TokenMutation {
  if (!Object.hasOwn(tokens, from)) throw new Error("That token no longer exists");
  const to = cleanStorageName(draft.name, draft.kind);
  if (to !== from && Object.hasOwn(tokens, to)) throw new Error(`A token named “${displayName(to, draft.kind)}” already exists`);
  if (from === to) return { tokens, nodes };
  const replace = (value: string) => replaceReferences(value, (name) => "$" + (name === from ? to : name));
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(tokens)) next[name === from ? to : name] = replace(value);
  const problem = validateTokenMap(next);
  if (problem) throw new Error(problem);
  const changed: Record<string, LayerNode> = {};
  for (const [id, node] of Object.entries(nodes)) {
    const styles = rewrite(node.styles, replace);
    const attrs = rewrite(node.attrs, replace, true);
    changed[id] = styles === node.styles && attrs === node.attrs ? node : { ...node, styles, attrs };
  }
  return { tokens: next, nodes: changed };
}

export interface TokenUsageEntry {
  readonly count: number;
  readonly nodeIds: readonly string[];
  readonly tokenRefs: readonly string[];
}

/** Deterministic synchronous 64-bit FNV-1a hex digest over canonical sorted token entries. */
export function tokenContentHash(tokens: TokenMap | undefined): string {
  const entries = Object.keys(tokens ?? {}).sort().map((key) => [key, tokens![key]!]);
  const text = JSON.stringify(entries);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

export function normalizeTokenName(raw: string): string {
  const clean = raw.trim().replace(/^\$|^--/, "");
  if (!NAME.test(clean)) throw new Error(`Token name “${raw}” must start with a letter and contain only letters, numbers, or hyphens`);
  return clean;
}

export function tokenUsageDetails(nodes: Readonly<Record<string, LayerNode>>, tokens: TokenMap | undefined): Readonly<Record<string, TokenUsageEntry>> {
  const byNode = new Map<string, Set<string>>();
  const byToken = new Map<string, Set<string>>();
  if (!tokens || !Object.keys(tokens).length) return {};
  for (const name of Object.keys(tokens)) {
    byNode.set(name, new Set());
    byToken.set(name, new Set());
  }
  const collectNode = (nodeId: string, value: string) => {
    if (!value.includes("$")) return;
    for (const name of references(value)) if (Object.hasOwn(tokens, name)) byNode.get(name)!.add(nodeId);
  };
  for (const node of Object.values(nodes)) {
    for (const value of Object.values(node.styles)) collectNode(node.id, value);
    for (const [key, value] of Object.entries(node.attrs)) if (tokenAttribute(key)) collectNode(node.id, value);
  }
  for (const [owner, value] of Object.entries(tokens)) {
    if (!value.includes("$")) continue;
    for (const name of references(value)) if (Object.hasOwn(tokens, name)) byToken.get(name)!.add(owner);
  }
  const result: Record<string, TokenUsageEntry> = {};
  for (const name of Object.keys(tokens)) {
    const nodeIds = [...byNode.get(name)!].sort();
    const tokenRefs = [...byToken.get(name)!].sort();
    result[name] = { count: nodeIds.length + tokenRefs.length, nodeIds, tokenRefs };
  }
  return result;
}

/** Atomically creates or updates a batch of tokens by exact storage name (accepts optional `$` or `--` prefix). */
export function upsertTokens(
  tokens: TokenMap | undefined,
  entries: Readonly<Record<string, string | number>>,
): { readonly tokens: TokenMap | undefined; readonly created: readonly string[]; readonly updated: readonly string[] } {
  const current = tokens ?? {};
  const next: Record<string, string> = { ...current };
  const created: string[] = [];
  const updated: string[] = [];
  for (const [rawName, rawValue] of Object.entries(entries)) {
    const name = normalizeTokenName(rawName);
    const value = canonicalValue(String(rawValue));
    if (Object.hasOwn(current, name)) {
      if (!updated.includes(name) && !created.includes(name)) updated.push(name);
    } else if (!created.includes(name)) {
      created.push(name);
    }
    next[name] = value;
  }
  checkTokenLimit(next);
  const problem = validateTokenMap(next);
  if (problem) throw new Error(problem);
  return { tokens: Object.keys(next).length > 0 ? next : undefined, created, updated };
}

/** Renames an exact storage token name and rewrites every `$from` reference in tokens, styles, and drawn SVG attributes. */
export function renameStorageToken(
  tokens: TokenMap | undefined,
  nodes: Readonly<Record<string, LayerNode>>,
  fromRaw: string,
  toRaw: string,
): { readonly tokens: TokenMap | undefined; readonly nodes: Readonly<Record<string, LayerNode>>; readonly from: string; readonly to: string } {
  const current = tokens ?? {};
  const from = normalizeTokenName(fromRaw);
  const to = normalizeTokenName(toRaw);
  if (!Object.hasOwn(current, from)) throw new Error(`Token “${from}” does not exist`);
  if (to !== from && Object.hasOwn(current, to)) throw new Error(`A token named “${to}” already exists`);
  if (from === to) return { tokens, nodes, from, to };
  const replace = (value: string) => replaceReferences(value, (name) => "$" + (name === from ? to : name));
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(current)) next[name === from ? to : name] = replace(value);
  const problem = validateTokenMap(next);
  if (problem) throw new Error(problem);
  const changed: Record<string, LayerNode> = {};
  let anyNodeChanged = false;
  for (const [id, node] of Object.entries(nodes)) {
    const styles = rewrite(node.styles, replace);
    const attrs = rewrite(node.attrs, replace, true);
    if (styles === node.styles && attrs === node.attrs) {
      changed[id] = node;
    } else {
      anyNodeChanged = true;
      changed[id] = { ...node, styles, attrs };
    }
  }
  return { tokens: next, nodes: anyNodeChanged ? changed : nodes, from, to };
}

/** Atomically deletes a batch of tokens after verifying none is referenced by layers or remaining tokens. */
export function deleteTokens(
  tokens: TokenMap | undefined,
  nodes: Readonly<Record<string, LayerNode>>,
  rawNames: readonly string[],
): { readonly tokens: TokenMap | undefined; readonly deleted: readonly string[] } {
  const current = tokens ?? {};
  const unique: string[] = [];
  const missing: string[] = [];
  for (const raw of rawNames) {
    const name = normalizeTokenName(raw);
    if (!Object.hasOwn(current, name)) {
      if (!missing.includes(name)) missing.push(name);
    } else if (!unique.includes(name)) {
      unique.push(name);
    }
  }
  if (missing.length > 0) throw new Error(`Unknown token(s): ${missing.join(", ")}`);
  const removed = new Set(unique);
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(current)) {
    if (!removed.has(name)) next[name] = value;
  }
  // Check references in layers and remaining tokens simultaneously so mutually-referencing deleted tokens succeed.
  const inUse = new Set<string>();
  const scan = (value: string) => {
    if (!value.includes("$")) return;
    for (const ref of references(value)) if (removed.has(ref)) inUse.add(ref);
  };
  for (const node of Object.values(nodes)) {
    for (const value of Object.values(node.styles)) scan(value);
    for (const [key, value] of Object.entries(node.attrs)) if (tokenAttribute(key)) scan(value);
  }
  for (const value of Object.values(next)) scan(value);
  if (inUse.size > 0) throw new Error(`Token(s) still in use: ${[...inUse].sort().join(", ")}`);
  return { tokens: Object.keys(next).length > 0 ? next : undefined, deleted: unique };
}

export type TokenPatchOp =
  | { readonly op: "upsert"; readonly name: string; readonly value: string | number; readonly kind?: TokenKind }
  | { readonly op: "rename"; readonly from: string; readonly to: string; readonly kind?: TokenKind }
  | { readonly op: "delete"; readonly name: string; readonly replaceWith?: string };

export interface TokenPatchResult {
  readonly tokens: TokenMap | undefined;
  readonly nodes: Readonly<Record<string, LayerNode>>;
  readonly created: readonly string[];
  readonly updated: readonly string[];
  readonly renamed: readonly { readonly from: string; readonly to: string }[];
  readonly deleted: readonly string[];
  readonly replaced: readonly { readonly from: string; readonly with: string }[];
}

export class TokenPatchError extends Error {
  readonly code: "invalid_args" | "not_found" | "conflict" | "invalid_target";
  readonly opIndex: number;
  readonly details?: Readonly<Record<string, unknown>>;
  constructor(code: "invalid_args" | "not_found" | "conflict" | "invalid_target", opIndex: number, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "TokenPatchError";
    this.code = code;
    this.opIndex = opIndex;
    if (details) this.details = details;
  }
}

function canonicalStorageName(raw: string, kind?: TokenKind): string {
  const clean = normalizeTokenName(raw);
  if (!kind) return clean;
  const full = namespaceFor(kind, clean);
  if (!NAME.test(full) || !displayName(full, kind)) {
    throw new Error(`Token name “${raw}” with kind ${kind} must produce a valid non-empty suffixed name`);
  }
  return full;
}

/**
 * Atomically applies a sequence of token operations (`upsert`, `rename`, `delete` with optional `replaceWith`).
 * Validates reference integrity, cycles, CSS safety, and token limits before returning.
 */
export function patchTokenOps(
  tokens: TokenMap | undefined,
  nodes: Readonly<Record<string, LayerNode>>,
  ops: readonly TokenPatchOp[],
): TokenPatchResult {
  let current: Record<string, string> = { ...(tokens ?? {}) };
  let currentNodes: Readonly<Record<string, LayerNode>> = nodes;
  const initialKeys = new Set(Object.keys(current));
  const created: string[] = [];
  const updated: string[] = [];
  const renamed: { from: string; to: string }[] = [];
  const deleted: string[] = [];
  const replaced: { from: string; with: string }[] = [];
  const pendingDeletes: { name: string; opIndex: number }[] = [];
  const pendingDeletedNames = new Set<string>();

  const isBoundByNodes = (targetName: string): boolean => {
    for (const node of Object.values(currentNodes)) {
      for (const value of Object.values(node.styles)) {
        if (value.includes("$") && references(value).includes(targetName)) return true;
      }
      for (const [key, value] of Object.entries(node.attrs)) {
        if (tokenAttribute(key) && value.includes("$") && references(value).includes(targetName)) return true;
      }
    }
    return false;
  };

  const rewriteAll = (from: string, to: string, opIndex: number) => {
    const replace = (value: string) => replaceReferences(value, (ref) => "$" + (ref === from ? to : ref));
    const nextTokens: Record<string, string> = {};
    for (const [k, v] of Object.entries(current)) nextTokens[k] = replace(v);
    current = nextTokens;
    let changedAny = false;
    const nextNodes: Record<string, LayerNode> = {};
    for (const [id, node] of Object.entries(currentNodes)) {
      let nextStyles: StyleMap;
      let nextAttrs: StyleMap;
      try {
        nextStyles = rewrite(node.styles, replace);
        nextAttrs = rewrite(node.attrs, replace, true);
      } catch (error) {
        throw new TokenPatchError("invalid_args", opIndex, error instanceof Error ? error.message : "Rewritten token reference is invalid");
      }
      if (nextStyles === node.styles && nextAttrs === node.attrs) {
        nextNodes[id] = node;
      } else {
        changedAny = true;
        nextNodes[id] = { ...node, styles: nextStyles, attrs: nextAttrs };
      }
    }
    if (changedAny) currentNodes = nextNodes;
  };

  ops.forEach((op, opIndex) => {
    switch (op.op) {
      case "upsert": {
        let name: string;
        let value: string;
        try {
          name = canonicalStorageName(op.name, op.kind);
          value = canonicalValue(String(op.value));
        } catch (error) {
          throw new TokenPatchError("invalid_args", opIndex, error instanceof Error ? error.message : "Invalid token upsert");
        }
        if (pendingDeletedNames.has(name)) {
          throw new TokenPatchError("invalid_target", opIndex, `Token “${name}” was deleted earlier in this batch and cannot be recreated without replaceWith`, { name });
        }
        const existed = Object.hasOwn(current, name);
        current[name] = value;
        if (existed || initialKeys.has(name)) {
          if (!updated.includes(name) && !created.includes(name)) updated.push(name);
        } else if (!created.includes(name)) {
          created.push(name);
        }
        break;
      }
      case "rename": {
        let from: string;
        let to: string;
        try {
          from = normalizeTokenName(op.from);
          to = canonicalStorageName(op.to, op.kind);
        } catch (error) {
          throw new TokenPatchError("invalid_args", opIndex, error instanceof Error ? error.message : "Invalid token rename");
        }
        if (!Object.hasOwn(current, from)) {
          throw new TokenPatchError("not_found", opIndex, `Token “${from}” does not exist`, { from });
        }
        if (to !== from && pendingDeletedNames.has(to)) {
          throw new TokenPatchError("invalid_target", opIndex, `Token “${to}” was deleted earlier in this batch and cannot be reused without replaceWith`, { from, to });
        }
        if (to !== from && Object.hasOwn(current, to)) {
          throw new TokenPatchError("conflict", opIndex, `A token named “${to}” already exists`, { from, to });
        }
        if (from === to) break;
        const val = current[from]!;
        delete current[from];
        current[to] = val;
        rewriteAll(from, to, opIndex);
        renamed.push({ from, to });
        break;
      }
      case "delete": {
        let name: string;
        try {
          name = normalizeTokenName(op.name);
        } catch (error) {
          throw new TokenPatchError("invalid_args", opIndex, error instanceof Error ? error.message : "Invalid token name");
        }
        if (!Object.hasOwn(current, name)) {
          throw new TokenPatchError("not_found", opIndex, `Token “${name}” does not exist`, { name });
        }
        if (op.replaceWith !== undefined) {
          let target: string;
          try {
            target = normalizeTokenName(op.replaceWith);
          } catch (error) {
            throw new TokenPatchError("invalid_args", opIndex, error instanceof Error ? error.message : "Invalid replaceWith token name");
          }
          if (target === name) {
            throw new TokenPatchError("invalid_args", opIndex, `replaceWith cannot be the same token “${name}”`, { name, replaceWith: target });
          }
          if (!Object.hasOwn(current, target)) {
            throw new TokenPatchError("not_found", opIndex, `Replacement token “${target}” does not exist`, { name, replaceWith: target });
          }
          delete current[name];
          rewriteAll(name, target, opIndex);
          deleted.push(name);
          replaced.push({ from: name, with: target });
        } else {
          if (isBoundByNodes(name)) {
            throw new TokenPatchError(
              "invalid_target",
              opIndex,
              `Token “${name}” is still in use by layer(s). Pass replaceWith on delete or remove bindings first`,
              { inUse: [name], hint: "Pass replaceWith to rebind references before deletion, or remove bindings from layers first." },
            );
          }
          delete current[name];
          deleted.push(name);
          pendingDeletes.push({ name, opIndex });
          pendingDeletedNames.add(name);
        }
        break;
      }
      default:
        throw new TokenPatchError("invalid_args", opIndex, `Unknown token op`);
    }
  });

  // Verify deleted tokens without replaceWith are no longer referenced by any layer or remaining token.
  if (pendingDeletes.length > 0) {
    const removedNames = new Set(pendingDeletes.map((d) => d.name).filter((name) => !Object.hasOwn(current, name)));
    if (removedNames.size > 0) {
      const inUse = new Set<string>();
      const scan = (value: string) => {
        if (!value.includes("$")) return;
        for (const ref of references(value)) if (removedNames.has(ref)) inUse.add(ref);
      };
      for (const node of Object.values(currentNodes)) {
        for (const value of Object.values(node.styles)) scan(value);
        for (const [key, value] of Object.entries(node.attrs)) if (tokenAttribute(key)) scan(value);
      }
      for (const value of Object.values(current)) scan(value);
      if (inUse.size > 0) {
        const list = [...inUse].sort();
        const first = pendingDeletes.find((d) => inUse.has(d.name))!;
        throw new TokenPatchError(
          "invalid_target",
          first.opIndex,
          `Token(s) still in use: ${list.join(", ")}. Pass replaceWith on delete or remove bindings first`,
          { inUse: list, hint: "Pass replaceWith to rebind references before deletion, or remove bindings from layers first." },
        );
      }
    }
  }

  try {
    checkTokenLimit(current);
  } catch (error) {
    throw new TokenPatchError("invalid_args", ops.length - 1, error instanceof Error ? error.message : "Too many tokens");
  }
  const problem = validateTokenMap(current);
  if (problem) {
    throw new TokenPatchError("invalid_args", ops.length - 1, problem);
  }

  return {
    tokens: Object.keys(current).length > 0 ? current : undefined,
    nodes: currentNodes,
    created,
    updated,
    renamed,
    deleted,
    replaced,
  };
}

export function deleteToken(tokens: TokenMap, nodes: Readonly<Record<string, LayerNode>>, storageName: string): TokenMap {
  if (!Object.hasOwn(tokens, storageName)) throw new Error("That token no longer exists");
  if (tokenUsage(nodes, tokens).has(storageName)) throw new Error("This token is in use. Remove its bindings before deleting it");
  const next = { ...tokens };
  delete next[storageName];
  return next;
}
