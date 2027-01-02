import { oneLine, rejectCssValue } from "./css.ts";
import type { StyleMap } from "./types.ts";

/**
 * Design tokens by name, without leading dashes. A style refers to one as `$name`, because the sanitizer refuses `var()`.
 * Write references as longhands (`background-color`, `border-width`): a shorthand cannot tell a color token from a size token.
 */
export type TokenMap = Readonly<Record<string, string>>;

const NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
/** Quoted text and url() come first, so that a dollar sign inside them stays text. */
const REFERENCE = /"[^"]*"|'[^']*'|url\([^()]*\)|\$([A-Za-z][A-Za-z0-9-]*)/g;
export const MAX_TOKENS = 1000;
/** How many tokens may refer to one another in a row. */
const MAX_CHAIN = 100;

export function checkTokenLimit(input: unknown): void {
  if (input && typeof input === "object" && Object.keys(input).length > MAX_TOKENS) {
    throw new Error("This document contains more than 1,000 design tokens");
  }
}

/** Rewrites every `var(--name, fallback)` by what `read` returns. */
export function replaceVars(value: string, read: (name: string, fallback: string | null) => string): string {
  let done = "";
  let rest = value;
  for (;;) {
    const found = /(?<![\w-])var\(\s*--([\w-]+)\s*/i.exec(rest);
    if (!found) return done + rest;
    const start = found.index + found[0].length;
    let end = start;
    for (let depth = 1; end < rest.length; end += 1) {
      if (rest[end] === "(") depth += 1;
      if (rest[end] === ")") depth -= 1;
      if (depth === 0) break;
    }
    const inner = rest.slice(start, end);
    done += rest.slice(0, found.index) + read(found[1]!, inner.startsWith(",") ? replaceVars(inner.slice(1).trim(), read) : null);
    rest = rest.slice(end + 1);
  }
}

export const replaceReferences = (value: string, read: (name: string) => string) => value.replace(REFERENCE, (whole, name?: string) => (name === undefined ? whole : read(name)));

/** `$name` as CSS writes it. */
export const referencesToVars = (value: string) => replaceReferences(value, (name) => `var(--${name})`);

/** Checks token input. Names may start with two dashes, values may refer to other tokens as `$name` or `var(--name)`. */
export function sanitizeTokens(input: unknown, dropped: string[] = []): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return clean;
  let count = 0;
  for (const [rawName, raw] of Object.entries(input)) {
    const name = rawName.replace(/^--|^\$/, "");
    const drop = (reason: string) => dropped.push(`token ${rawName.slice(0, 60)}: ${reason}`);
    if (!NAME.test(name)) {
      drop("not a plain name");
      continue;
    }
    if (typeof raw !== "string" && typeof raw !== "number") {
      drop("not a text value");
      continue;
    }
    const text = oneLine(String(raw));
    const value = text.length > 4000 ? text : replaceVars(text, (reference) => `$${reference}`);
    const reason = value === "" ? "empty" : rejectCssValue(value);
    if (reason) {
      drop(reason);
      continue;
    }
    if (count >= MAX_TOKENS) {
      drop("too many tokens");
      continue;
    }
    count += 1;
    clean[name] = value;
  }
  return clean;
}

type Resolver = (value: string) => string | null;
const resolvers = new WeakMap<TokenMap, Resolver>();
const NONE: TokenMap = {};

function resolverFor(tokens: TokenMap): Resolver {
  const cached = resolvers.get(tokens);
  if (cached) return cached;
  const known = new Map<string, string | null>();
  let depth = 0;
  const token = (name: string): string | null => {
    if (known.has(name)) return known.get(name)!;
    if (!Object.hasOwn(tokens, name)) return null;
    known.set(name, null);
    const raw: unknown = tokens[name];
    depth += 1;
    const value = depth <= MAX_CHAIN && typeof raw === "string" && rejectCssValue(raw) === null ? resolve(raw) : null;
    depth -= 1;
    known.set(name, value);
    return value;
  };
  const resolve: Resolver = (value) => {
    let missing = false;
    const text = replaceReferences(value, (name) => {
      const found = token(name);
      if (found === null) missing = true;
      return found ?? "";
    });
    return missing || (text !== value && rejectCssValue(text) !== null) ? null : text;
  };
  resolvers.set(tokens, resolve);
  return resolve;
}

/** The value with each token replaced, or null when a token is unknown, refers to itself or holds unsafe text. */
export const resolveTokenValue = (value: string, tokens: TokenMap = NONE): string | null => (value.includes("$") ? resolverFor(tokens)(value) : value);

const DRAWN = /^(fill|stroke|color|opacity|stop-|flood-|font-|letter-spacing)/;

export const tokenAttribute = (name: string) => DRAWN.test(name);

export function resolveSvgAttrs(attrs: StyleMap, tokens?: TokenMap): StyleMap {
  if (!Object.values(attrs).some((value) => value.includes("$"))) return attrs;
  return Object.fromEntries(Object.entries(attrs).flatMap(([name, value]) => {
    const text = tokenAttribute(name) ? resolveTokenValue(value, tokens) : value;
    return text === null ? [] : [[name, text]];
  }));
}

/** Styles ready for an element. A declaration whose token cannot be resolved is left out, as a browser would. */
export function resolveStyleTokens(styles: StyleMap, tokens: TokenMap = NONE): StyleMap {
  if (!Object.values(styles).some((value) => value.includes("$"))) return styles;
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(styles)) {
    const text = resolveTokenValue(value, tokens);
    if (text !== null) resolved[name] = text;
  }
  return resolved;
}

/** Styles that keep their tokens as `var(--name)`, for code that also ships `tokensToCss`. */
export function styleTokensToVars(styles: StyleMap, tokens: TokenMap = NONE): StyleMap {
  if (!Object.values(styles).some((value) => value.includes("$"))) return styles;
  return Object.fromEntries(Object.entries(styles).filter(([, value]) => resolveTokenValue(value, tokens) !== null).map(([name, value]) => [name, referencesToVars(value)]));
}

/** Names of the tokens that these values use, with the tokens those refer to. */
/** The names of the tokens that are new or have another value. */
export const setTokens = (before: TokenMap = NONE, after: TokenMap = NONE) => Object.keys(after).filter((name) => before[name] !== after[name]);
/** The names of the tokens that are gone. */
export const removedTokens = (before: TokenMap = NONE, after: TokenMap = NONE) => Object.keys(before).filter((name) => !Object.hasOwn(after, name));

/** The tokens that a layer names itself, whether they exist or not. What they refer to in turn is a matter of the token list. */
export function namedTokens({ styles, attrs }: { readonly styles: StyleMap; readonly attrs: StyleMap }): string[] {
  const names: string[] = [];
  for (const value of [...Object.values(styles), ...Object.entries(attrs).filter(([key]) => tokenAttribute(key)).map(([, text]) => text)]) {
    if (value.includes("$")) replaceReferences(value, (name) => "$" + names[names.push(name) - 1]!);
  }
  return names;
}

export function usedTokens(values: Iterable<string>, tokens: TokenMap = NONE): string[] {
  const found = new Set<string>();
  const visit = (value: string) => {
    if (!value.includes("$") || resolveTokenValue(value, tokens) === null) return;
    replaceReferences(value, (name) => {
      if (!found.has(name)) {
        found.add(name);
        visit(tokens[name]!);
      }
      return "";
    });
  };
  for (const value of values) visit(value);
  return [...found];
}

/** The tokens as custom properties: `:root { --name: value; }`. Tokens that cannot be resolved are left out. */
export function tokensToCss(tokens: TokenMap | undefined, selector = ":root"): string {
  const clean = sanitizeTokens(tokens);
  const lines = Object.entries(clean).filter(([, value]) => resolveTokenValue(value, clean) !== null).map(([name, value]) => `  --${name}: ${referencesToVars(value)};`);
  return lines.length > 0 ? `${selector} {\n${lines.join("\n")}\n}` : "";
}
