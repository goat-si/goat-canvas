import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NAMESPACE, TOOLS } from "../src/mcp/schemas.ts";

export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024; // 2 MiB (GOAT cap is 32 MiB)
export const MAX_MANIFEST_BUNDLE_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_MANIFEST_FILE_BYTES = 256 * 1024; // 256 KiB
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const VALID_SLOTS = new Set(["rail", "right_dock", "tab", "modal"]);
const REQUIRED_PERMISSION_KEYS = ["bots", "composerChip", "externalAcp", "localAgent", "network", "storage"];
const RESOURCE_ATTRS = new Set([
  "src",
  "href",
  "xlink:href",
  "poster",
  "action",
  "formaction",
  "background",
  "cite",
  "ping",
  "srcdoc",
]);
const SVG_URL_FUNC_ATTRS = new Set([
  "fill",
  "stroke",
  "clip-path",
  "mask",
  "filter",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "shape-outside",
  "offset-path",
]);

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

function decodeHtmlEntities(input) {
  return input.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (match, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    const replacement = NAMED_ENTITIES[named.toLowerCase()];
    return replacement ?? match;
  });
}

function decodeCssEscapes(input) {
  return input.replace(/\\([0-9a-f]{1,6}[ \t\r\n\f]?|[^\r\n\f])/gi, (_match, seq) => {
    if (/^[0-9a-f]/i.test(seq)) {
      const code = Number.parseInt(seq.trim(), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return "\uFFFD";
    }
    return seq;
  });
}

function stripControlAndSpace(value) {
  return value.replace(/[\u0000-\u0020]+/g, "");
}

function isAllowedDataUri(raw) {
  const normalized = stripControlAndSpace(raw).toLowerCase();
  if (!normalized.startsWith("data:")) return false;
  // Disallow HTML data URIs which can embed arbitrary documents/external subresources.
  if (/^data:(?:text\/html|application\/xhtml\+xml)(?:[;,]|$)/i.test(normalized)) return false;
  return true;
}

function isAllowedResourceUrl(raw, { allowFragment = false } = {}) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (allowFragment && trimmed.startsWith("#")) return true;
  return isAllowedDataUri(trimmed);
}

/**
 * Strip CSS block comments while preserving string literals so url() / @import inside
 * comments cannot hide or trigger false positives.
 */
function stripCssComments(css) {
  let out = "";
  let i = 0;
  let quote = "";
  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ";
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function checkCss(css, location, violations) {
  const clean = stripCssComments(css);
  // Scan linearly outside CSS strings to detect @import, url(...), and image-set(...)
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "\"" || ch === "'") {
      i = skipCssString(clean, i);
      continue;
    }
    if (ch === "@") {
      const ident = readCssIdent(clean, i + 1);
      const decoded = decodeCssEscapes(ident.value).toLowerCase();
      if (decoded === "import") {
        violations.push(`${location}: disallowed CSS @import rule`);
      }
      i = ident.next;
      continue;
    }
    if (isCssIdentStart(clean, i)) {
      const ident = readCssIdent(clean, i);
      const decoded = decodeCssEscapes(ident.value).toLowerCase();
      if (ident.next < clean.length && clean[ident.next] === "(") {
        if (decoded === "url" || decoded === "src") {
          const parsed = readCssFunctionArgs(clean, ident.next + 1);
          const target = unwrapCssStringOrRaw(parsed.value);
          if (!isAllowedResourceUrl(target, { allowFragment: true })) {
            violations.push(`${location}: disallowed CSS ${decoded}(${target.slice(0, 120)})`);
          }
          i = parsed.next;
          continue;
        }
        if (decoded === "image-set" || decoded === "-webkit-image-set") {
          const parsed = readCssFunctionArgs(clean, ident.next + 1);
          checkImageSetArgs(parsed.value, location, violations);
          i = parsed.next;
          continue;
        }
      }
      i = ident.next;
      continue;
    }
    i += 1;
  }
}

function skipCssString(text, start) {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function isCssIdentStart(text, i) {
  const ch = text[i];
  return ch === "\\" || ch === "-" || ch === "_" || /[A-Za-z]/.test(ch);
}

function readCssIdent(text, start) {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      // Consume CSS escape sequence: either 1-6 hex digits + optional single whitespace, or 1 char.
      let j = i + 1;
      let hexCount = 0;
      while (j < text.length && hexCount < 6 && /[0-9a-f]/i.test(text[j])) {
        j += 1;
        hexCount += 1;
      }
      if (hexCount > 0) {
        if (j < text.length && /[ \t\r\n\f]/.test(text[j])) j += 1;
        i = j;
      } else {
        i = Math.min(text.length, i + 2);
      }
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(ch)) {
      i += 1;
      continue;
    }
    break;
  }
  return { value: text.slice(start, i), next: i };
}

function readCssFunctionArgs(text, start) {
  let i = start;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "\"" || ch === "'") {
      i = skipCssString(text, i);
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { value: text.slice(start, i), next: i + 1 };
    }
    i += 1;
  }
  return { value: text.slice(start), next: text.length };
}

function unwrapCssStringOrRaw(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return decodeCssEscapes(trimmed.slice(1, -1)).trim();
  }
  return decodeCssEscapes(trimmed).trim();
}

function checkImageSetArgs(args, location, violations) {
  // Check both nested url(...) and bare string candidates inside image-set(...)
  checkCss(args, location, violations);
  let i = 0;
  while (i < args.length) {
    const ch = args[i];
    if (ch === "\"" || ch === "'") {
      const end = skipCssString(args, i);
      // Skip strings immediately inside url("...") which were already checked above
      const before = args.slice(0, i).trimEnd();
      if (!before.endsWith("(")) {
        const candidate = unwrapCssStringOrRaw(args.slice(i, end));
        if (!isAllowedResourceUrl(candidate, { allowFragment: true })) {
          violations.push(`${location}: disallowed CSS image-set(${candidate.slice(0, 120)})`);
        }
      }
      i = end;
      continue;
    }
    i += 1;
  }
}

/**
 * Parse HTML srcset candidates following WHATWG HTML "parse a srcset attribute":
 * a URL token collects non-whitespace characters; if it ends with `,`, the candidate
 * has no descriptor and the next candidate begins immediately after the trailing commas.
 */
function parseSrcsetUrls(srcset) {
  const urls = [];
  let i = 0;
  const len = srcset.length;

  while (i < len) {
    // 1. Skip leading ASCII whitespace and commas
    while (i < len && /[\t\n\f\r ,]/.test(srcset[i])) i += 1;
    if (i >= len) break;

    // 2. Collect URL (sequence of non-ASCII-whitespace characters)
    const urlStart = i;
    while (i < len && !/[\t\n\f\r ]/.test(srcset[i])) i += 1;
    const rawUrl = srcset.slice(urlStart, i);

    // 3. Trailing comma terminates candidate with no descriptor
    if (rawUrl.endsWith(",")) {
      const cleaned = rawUrl.replace(/,+$/, "");
      if (cleaned) urls.push(cleaned);
      continue;
    }

    if (rawUrl) urls.push(rawUrl);

    // 4. Otherwise, parse descriptor tokens until an unparenthesized comma
    let parenDepth = 0;
    while (i < len) {
      const ch = srcset[i];
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === "," && parenDepth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }

  return urls;
}

/**
 * Parse opening tag attributes from HTML starting right after the tag name.
 * Returns { attrs: Array<{ name: string, value: string }>, nextIndex: number }.
 */
function parseHtmlTagAttributes(html, startIndex) {
  const attrs = [];
  let i = startIndex;
  const len = html.length;
  while (i < len) {
    while (i < len && /\s/.test(html[i])) i += 1;
    if (i >= len) break;
    if (html[i] === ">") return { attrs, nextIndex: i + 1 };
    if (html[i] === "/" && html[i + 1] === ">") return { attrs, nextIndex: i + 2 };

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(html[i])) i += 1;
    const name = html.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }
    while (i < len && /\s/.test(html[i])) i += 1;
    let value = "";
    if (i < len && html[i] === "=") {
      i += 1;
      while (i < len && /\s/.test(html[i])) i += 1;
      if (i < len && (html[i] === "\"" || html[i] === "'")) {
        const quote = html[i];
        i += 1;
        const valStart = i;
        while (i < len && html[i] !== quote) i += 1;
        value = decodeHtmlEntities(html.slice(valStart, i));
        if (i < len && html[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(html[i])) i += 1;
        value = decodeHtmlEntities(html.slice(valStart, i));
      }
    }
    attrs.push({ name, value });
  }
  return { attrs, nextIndex: len };
}

function findRawTextCloseTag(html, startIndex, tagName) {
  const closePattern = new RegExp(`</${tagName}(?=[\\s/>])`, "gi");
  closePattern.lastIndex = startIndex;
  const match = closePattern.exec(html);
  if (!match) return { contentEnd: html.length, nextIndex: html.length };
  const closeEnd = html.indexOf(">", match.index + match[0].length);
  return {
    contentEnd: match.index,
    nextIndex: closeEnd === -1 ? html.length : closeEnd + 1,
  };
}

/**
 * Validate a built single-file HTML bundle for forbidden external resource-loading
 * attributes, CSS @import rules, and CSS url() references without false positives
 * on inline JavaScript string literals.
 */
export function validateBundleHtml(html) {
  const violations = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Skip doctype, closing tags, processing instructions, CDATA
    const nextChar = html[lt + 1];
    if (!nextChar || !/[A-Za-z]/.test(nextChar)) {
      i = lt + 1;
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < len && /[A-Za-z0-9:-]/.test(html[nameEnd])) nameEnd += 1;
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
    const { attrs, nextIndex } = parseHtmlTagAttributes(html, nameEnd);

    const attrMap = new Map();
    for (const attr of attrs) {
      if (!attrMap.has(attr.name)) attrMap.set(attr.name, attr.value);
    }

    if (tagName === "base" && attrMap.has("href")) {
      violations.push(`<base href="${attrMap.get("href").slice(0, 120)}">: disallowed <base> element`);
    }

    if (tagName === "meta" && (attrMap.get("http-equiv") ?? "").trim().toLowerCase() === "refresh") {
      violations.push(`<meta http-equiv="refresh">: disallowed redirect`);
    }

    for (const { name, value } of attrs) {
      if (name === "style" || SVG_URL_FUNC_ATTRS.has(name)) {
        checkCss(value, `<${tagName} ${name}>`, violations);
        continue;
      }
      if (name === "srcset" || name === "imagesrcset") {
        const urls = parseSrcsetUrls(value);
        if (urls.length === 0 && value.trim().length > 0) {
          violations.push(`<${tagName} ${name}>: invalid empty srcset candidates`);
        }
        for (const url of urls) {
          if (!isAllowedResourceUrl(url, { allowFragment: false })) {
            violations.push(`<${tagName} ${name}>: disallowed external resource "${url.slice(0, 120)}"`);
          }
        }
        continue;
      }
      if (name === "srcdoc") {
        violations.push(`<${tagName} srcdoc>: disallowed embedded document attribute`);
        continue;
      }
      if (name === "data" && tagName === "object") {
        if (!isAllowedResourceUrl(value, { allowFragment: false })) {
          violations.push(`<object data="${value.slice(0, 120)}">: disallowed external resource`);
        }
        continue;
      }
      if (RESOURCE_ATTRS.has(name)) {
        const allowFragment = name === "href" || name === "xlink:href";
        if (!isAllowedResourceUrl(value, { allowFragment })) {
          violations.push(`<${tagName} ${name}="${value.slice(0, 120)}">: disallowed external resource`);
        }
      }
    }

    if (tagName === "script") {
      // Do not inspect inline JS string literals; jump past </script>.
      const close = findRawTextCloseTag(html, nextIndex, "script");
      i = close.nextIndex;
      continue;
    }

    if (tagName === "style") {
      const close = findRawTextCloseTag(html, nextIndex, "style");
      const css = html.slice(nextIndex, close.contentEnd);
      checkCss(css, "<style>", violations);
      i = close.nextIndex;
      continue;
    }

    i = nextIndex;
  }

  return violations;
}

export function validateManifest(manifest, expectedRuntimeTools = TOOLS, pkgVersion) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("goat-app.json must be a JSON object");
  }
  if (manifest.schemaVersion !== 1) throw new Error("schemaVersion must be 1");
  if (
    typeof manifest.name !== "string" ||
    !manifest.name.trim() ||
    [...manifest.name].length > 80 ||
    CONTROL_CHAR_RE.test(manifest.name)
  ) {
    throw new Error("name must be a single-line non-empty string (<= 80 chars, no control chars)");
  }
  if (
    typeof manifest.description !== "string" ||
    !manifest.description.trim() ||
    [...manifest.description].length > 1000 ||
    CONTROL_CHAR_RE.test(manifest.description)
  ) {
    throw new Error("description must be a non-empty string (<= 1000 chars, no control chars)");
  }
  if (typeof manifest.version !== "string" || manifest.version.length > 64 || !SEMVER_RE.test(manifest.version)) {
    throw new Error("version must be a semver string (<= 64 chars)");
  }
  if (pkgVersion !== undefined && manifest.version !== pkgVersion) {
    throw new Error(`goat-app.json version (${manifest.version}) must match package.json version (${pkgVersion})`);
  }
  if (typeof manifest.minGoatVersion !== "string" || manifest.minGoatVersion.length > 64 || !SEMVER_RE.test(manifest.minGoatVersion)) {
    throw new Error("minGoatVersion must be a semver string (<= 64 chars)");
  }
  if (typeof manifest.id !== "string" || manifest.id.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.id)) {
    throw new Error("id must be a kebab-case string (<= 64 chars)");
  }
  if (typeof manifest.slug !== "string" || manifest.slug.length > 40 || !/^[a-z0-9_]+$/.test(manifest.slug)) {
    throw new Error("slug must be a snake_case string (<= 40 chars)");
  }
  if (manifest.level !== 1) throw new Error("level must be 1");
  if (!manifest.runtime || typeof manifest.runtime !== "object" || Array.isArray(manifest.runtime)) {
    throw new Error("runtime must be an object");
  }
  if ("sidecar" in manifest.runtime && manifest.runtime.sidecar !== undefined) {
    throw new Error("level 1 manifest must not declare runtime.sidecar");
  }
  if (manifest.runtime.entry !== "dist/index.html") throw new Error("runtime.entry must be dist/index.html");
  if (
    typeof manifest.runtime.bundleMaxBytes !== "number" ||
    !Number.isInteger(manifest.runtime.bundleMaxBytes) ||
    manifest.runtime.bundleMaxBytes <= 0 ||
    manifest.runtime.bundleMaxBytes > MAX_MANIFEST_BUNDLE_BYTES
  ) {
    throw new Error("runtime.bundleMaxBytes must be an integer > 0 and <= 32 MiB");
  }
  if (typeof manifest.runtime.wasm !== "boolean") throw new Error("runtime.wasm must be a boolean");
  if (
    !Array.isArray(manifest.ui?.slots) ||
    manifest.ui.slots.length === 0 ||
    !manifest.ui.slots.every((slot) => typeof slot === "string" && VALID_SLOTS.has(slot)) ||
    new Set(manifest.ui.slots).size !== manifest.ui.slots.length ||
    !manifest.ui.slots.includes(manifest.ui.defaultSlot)
  ) {
    throw new Error("ui.slots must be non-empty unique valid slots including ui.defaultSlot");
  }
  if (typeof manifest.ui?.icon !== "string" || !manifest.ui.icon.trim() || manifest.ui.icon.length > 64) {
    throw new Error("ui.icon must be a non-empty string (<= 64 chars)");
  }
  if (!manifest.permissions || typeof manifest.permissions !== "object" || Array.isArray(manifest.permissions)) {
    throw new Error("permissions must be an object");
  }
  const permKeys = Object.keys(manifest.permissions).sort();
  if (JSON.stringify(permKeys) !== JSON.stringify(REQUIRED_PERMISSION_KEYS)) {
    throw new Error(`permissions keys must be exactly: ${REQUIRED_PERMISSION_KEYS.join(", ")}`);
  }
  for (const key of REQUIRED_PERMISSION_KEYS) {
    if (typeof manifest.permissions[key] !== "boolean") {
      throw new Error(`permissions.${key} must be a boolean`);
    }
  }
  if (manifest.mcp?.namespace !== `app.${manifest.slug}`) {
    throw new Error("mcp.namespace must match app.<slug>");
  }
  if (manifest.mcp.namespace !== NAMESPACE) {
    throw new Error(`mcp.namespace (${manifest.mcp.namespace}) must match runtime NAMESPACE (${NAMESPACE})`);
  }
  const expectedTools = expectedRuntimeTools.map(({ name, description, readOnly, annotations, inputSchema }) => ({
    name,
    description,
    readOnly,
    annotations,
    inputSchema,
  }));
  if (JSON.stringify(manifest.mcp?.tools) !== JSON.stringify(expectedTools)) {
    throw new Error("goat-app.json mcp.tools must match src/mcp/schemas.ts TOOLS 1:1");
  }
  for (const tool of manifest.mcp.tools) {
    if (typeof tool.name !== "string" || !tool.name) throw new Error("tool.name missing");
    if (typeof tool.description !== "string" || !tool.description) throw new Error(`tool ${tool.name} description missing`);
    if (typeof tool.readOnly !== "boolean") throw new Error(`tool ${tool.name} must declare boolean readOnly`);
    if (!tool.annotations || typeof tool.annotations.readOnlyHint !== "boolean" || "consequentialHint" in tool.annotations) {
      throw new Error(`tool ${tool.name} must declare standard MCP annotations only`);
    }
    if (tool.inputSchema?.type !== "object") throw new Error(`tool ${tool.name} inputSchema must be object`);
  }
}

export function checkBundle({
  distDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist"),
  manifestPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "goat-app.json"),
  packageJsonPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json"),
} = {}) {
  const distFiles = readdirSync(distDir);
  if (distFiles.length !== 1 || distFiles[0] !== "index.html") {
    throw new Error(`Expected ${distDir} to contain only index.html, found: ${distFiles.join(", ")}`);
  }
  const indexPath = join(distDir, "index.html");
  const bundleSize = statSync(indexPath).size;
  if (bundleSize <= 0 || bundleSize > MAX_BUNDLE_BYTES) {
    throw new Error(`dist/index.html size ${bundleSize} exceeds 2 MiB cap (${MAX_BUNDLE_BYTES})`);
  }

  const html = readFileSync(indexPath, "utf8");
  const violations = validateBundleHtml(html);
  if (violations.length > 0) {
    throw new Error(`dist/index.html references external or disallowed network assets:\n- ${violations.join("\n- ")}`);
  }

  const manifestSize = statSync(manifestPath).size;
  if (manifestSize <= 0 || manifestSize > MAX_MANIFEST_FILE_BYTES) {
    throw new Error(`goat-app.json size ${manifestSize} exceeds 256 KiB cap (${MAX_MANIFEST_FILE_BYTES})`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  validateManifest(manifest, TOOLS, pkg.version);

  if (bundleSize > manifest.runtime.bundleMaxBytes) {
    throw new Error(`dist/index.html size ${bundleSize} exceeds manifest runtime.bundleMaxBytes (${manifest.runtime.bundleMaxBytes})`);
  }

  return { bundleSize, manifest };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dist-dir" && argv[i + 1]) {
      opts.distDir = resolve(argv[++i]);
    } else if (arg === "--manifest" && argv[i + 1]) {
      opts.manifestPath = resolve(argv[++i]);
    } else if (arg === "--package" && argv[i + 1]) {
      opts.packageJsonPath = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2));
  const { bundleSize, manifest } = checkBundle(opts);
  console.log(
    `Bundle OK: ${(bundleSize / 1024).toFixed(1)} KiB; manifest OK: ${manifest.id}@${manifest.version} (minGoatVersion ${manifest.minGoatVersion}, ${manifest.mcp.tools.length} tools)`,
  );
}
