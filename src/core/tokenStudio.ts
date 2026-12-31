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

export function deleteToken(tokens: TokenMap, nodes: Readonly<Record<string, LayerNode>>, storageName: string): TokenMap {
  if (!Object.hasOwn(tokens, storageName)) throw new Error("That token no longer exists");
  if (tokenUsage(nodes, tokens).has(storageName)) throw new Error("This token is in use. Remove its bindings before deleting it");
  const next = { ...tokens };
  delete next[storageName];
  return next;
}
