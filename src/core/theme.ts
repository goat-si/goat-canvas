import { kindOfToken, namespaceFor, type TokenKind } from "./tokenStudio.ts";
import { replaceReferences, resolveTokenValue, sanitizeTokens, type TokenMap } from "./tokens.ts";

const SAFE_NAME = /^[a-z][a-z0-9-]*$/;

function themeName(name: string, kind: TokenKind): string {
  const full = namespaceFor(kind, name).toLowerCase();
  return full.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || `${kind.toLowerCase()}-token`;
}

/** Deterministic Tailwind v4 theme CSS. Only sanitized, resolved values enter the output. */
export function tailwindTheme(tokens: TokenMap | undefined): string {
  const clean = sanitizeTokens(tokens);
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const name of Object.keys(clean).sort()) {
    const kind = kindOfToken(name, resolveTokenValue(clean[name]!, clean) ?? clean[name]!);
    const base = themeName(name, kind);
    let cssName = base;
    let suffix = 2;
    while (used.has(cssName)) cssName = `${base}-${suffix++}`;
    used.add(cssName);
    names.set(name, cssName);
  }
  const lines: string[] = [];
  for (const name of Object.keys(clean).sort()) {
    const value = clean[name]!;
    if (resolveTokenValue(value, clean) === null) continue;
    const cssName = names.get(name)!;
    const rendered = replaceReferences(value, (key) => `var(--${names.get(key)!})`);
    if (!SAFE_NAME.test(cssName)) continue;
    lines.push(`  --${cssName}: ${rendered};`);
  }
  return lines.length > 0 ? `@theme {\n${lines.join("\n")}\n}` : "@theme {\n}";
}
