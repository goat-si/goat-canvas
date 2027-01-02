import { escapeAttr, escapeText } from "./codegen.ts";
import { toKebab, UNITLESS } from "./css.ts";
import { decodeEntities, VOID_TAGS } from "./html.ts";

/** What stands in the way: a value that only the running program knows, a component of the program, or code that cannot be read. */
export type JsxProblem = "value" | "component" | "code";
/** What is wrong with the code, and in which line. `part` is the piece of code that it is about. */
export class JsxError extends Error {
  readonly line: number;
  readonly kind: JsxProblem;
  readonly part: string;
  constructor(message: string, line: number, kind: JsxProblem, part: string) {
    super(message);
    this.name = "JsxError";
    this.line = line;
    this.kind = kind;
    this.part = part;
  }
}

type Literal = string | number | boolean | null | { readonly [key: string]: Literal };

const MAX_DEPTH = 200;
const ATTRIBUTES: Readonly<Record<string, string>> = { className: "class", htmlFor: "for", defaultValue: "value", defaultChecked: "checked", readOnly: "readonly", colSpan: "colspan", rowSpan: "rowspan", dateTime: "datetime", xlinkHref: "href" };
/** Drawing attributes that keep their capital letters in SVG. All others are written with hyphens there. */
const KEPT = /^(viewBox|preserveAspectRatio|gradientUnits|gradientTransform|spreadMethod|pattern(Units|ContentUnits|Transform)|clipPathUnits|mask(Units|ContentUnits)|marker(Width|Height|Units)|ref[XY]|pathLength|stdDeviation|filterUnits|primitiveUnits|textLength|lengthAdjust|startOffset)$/;
/** They say how the code behaves and nothing about a still picture. */
const IGNORED = /^(key|ref|on[A-Z]\w*|dangerouslySetInnerHTML|suppress\w+)$/;

/**
 * Turns JSX into HTML if everything that is shown is written out in it. Nothing is ever run: the reader knows texts, numbers, `true`,
 * `false`, `null` and plain objects of them, and refuses every other expression by name and line. Around the JSX may stand the
 * component that returns it.
 */
export function jsxToHtml(source: string): string {
  let at = startOf(source);
  const fail = (message: string, kind: JsxProblem = "code", part = ""): never => {
    throw new JsxError(message, source.slice(0, at).split("\n").length, kind, part);
  };
  const space = () => {
    for (;;) {
      while (/\s/.test(source[at] ?? "")) at += 1;
      if (source.startsWith("/*", at)) {
        const end = source.indexOf("*/", at + 2);
        at = end < 0 ? source.length : end + 2;
      } else if (source.startsWith("//", at)) {
        const end = source.indexOf("\n", at);
        at = end < 0 ? source.length : end;
      } else return;
    }
  };
  const take = (text: string) => {
    if (!source.startsWith(text, at)) fail(`"${text}" is missing`);
    at += text.length;
  };
  /** The expression from here to the end of its braces, for a message. */
  /** A value that is not written out. It is named by how it begins. */
  const unknown = (): never => {
    const part = `{${source.slice(at, at + 40).split(/[\n}]/)[0]!.trim()}}`;
    return fail(`${part} depends on the running program. Write the value itself`, "value", part);
  };

  const quoted = (): string => {
    const quote = source[at]!;
    let text = "";
    for (at += 1; source[at] !== quote; at += 1) {
      if (at >= source.length || (quote !== "`" && source[at] === "\n")) fail("a text is not closed");
      if (quote === "`" && source.startsWith("${", at)) fail("a text with ${...} depends on the running program", "value", "${...}");
      if (source[at] !== "\\") {
        text += source[at];
        continue;
      }
      at += 1;
      const code = /^(?:u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\}|x([0-9a-fA-F]{2}))/.exec(source.slice(at, at + 10));
      if (code) {
        const value = Number.parseInt((code[1] ?? code[2] ?? code[3])!, 16);
        text += value <= 0x10ffff ? String.fromCodePoint(value) : "\ufffd";
        at += code[0].length - 1;
      } else text += { n: "\n", t: "\t", r: "\r", "\n": "" }[source[at]!] ?? source[at];
    }
    at += 1;
    return text;
  };
  const literal = (depth = 0): Literal => {
    space();
    const char = source[at] ?? "";
    if (char === '"' || char === "'" || char === "`") return quoted();
    const word = /^(?:-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|true|false|null|undefined)(?![\w$.(])/i.exec(source.slice(at, at + 40))?.[0];
    if (word) {
      at += word.length;
      return word === "true" ? true : word === "false" ? false : word === "null" || word === "undefined" ? null : Number(word);
    }
    if (char !== "{" || depth > 2) return unknown();
    at += 1;
    const result: Record<string, Literal> = {};
    for (;;) {
      space();
      if (source[at] === "}") {
        at += 1;
        return result;
      }
      const key = source[at] === '"' || source[at] === "'" ? quoted() : /^[A-Za-z_$][\w$]*/.exec(source.slice(at, at + 80))?.[0];
      if (!key) return unknown();
      if (source[at - 1] !== '"' && source[at - 1] !== "'") at += key.length;
      space();
      if (source[at] !== ":") fail(`${key} has no written value`);
      at += 1;
      Object.defineProperty(result, key, { value: literal(depth + 1), enumerable: true, configurable: true });
      space();
      if (source[at] === ",") at += 1;
      else if (source[at] !== "}") unknown();
    }
  };
  /** One expression in braces. The next character after it is the closing brace, or the expression was more than a literal. */
  const braced = (): Literal => {
    take("{");
    const start = at;
    const value = literal();
    space();
    if (source[at] !== "}") {
      at = start;
      unknown();
    }
    at += 1;
    return value;
  };
  const skipBraces = () => {
    let depth = 0;
    for (; at < source.length; at += 1) {
      const char = source[at]!;
      if (char === '"' || char === "'" || char === "`") {
        const end = closing(source, at);
        at = end;
      } else if (char === "{") depth += 1;
      else if (char === "}" && (depth -= 1) === 0) {
        at += 1;
        return;
      }
    }
    fail("a { is not closed");
  };

  const attributes = (isSvg: boolean): string => {
    let html = "";
    for (;;) {
      space();
      if (source[at] === "{") fail("{...} passes on values of the running program. Write the attributes out", "value", "{...}");
      const name = /^[A-Za-z_][\w:.-]*/.exec(source.slice(at, at + 100))?.[0];
      if (!name) return html;
      at += name.length;
      space();
      let value: Literal = true;
      if (source[at] === "=") {
        at += 1;
        space();
        if (IGNORED.test(name) && source[at] === "{") {
          skipBraces();
          continue;
        }
        value = source[at] === "{" ? braced() : decodeEntities(quoted());
      }
      if (IGNORED.test(name) || value === null || value === false) continue;
      if (name === "style" && typeof value === "object") {
        const css = Object.entries(value).flatMap(([key, item]) => {
          if (item === null || typeof item === "boolean") return [];
          const property = toKebab(key);
          return [`${property}:${typeof item === "number" && item !== 0 && !UNITLESS.has(property) && !property.startsWith("--") ? `${item}px` : String(item)}`];
        });
        html += ` style="${escapeAttr(css.join(";"))}"`;
        continue;
      }
      if (typeof value === "object") fail(`${name} takes a text or a number here`);
      const plain = ATTRIBUTES[name] ?? (isSvg && !KEPT.test(name) ? toKebab(name) : name);
      html += value === true ? ` ${plain}=""` : ` ${plain}="${escapeAttr(String(value))}"`;
    }
  };

  const element = (depth: number, inSvg: boolean): string => {
    if (depth > MAX_DEPTH) fail("the code is nested too deep");
    take("<");
    space();
    const name = /^[A-Za-z][\w.:-]*/.exec(source.slice(at, at + 100))?.[0] ?? "";
    if (/^[A-Z]|\./.test(name)) fail(`<${name}> is a component of the program. Only HTML elements can be drawn`, "component", `<${name}>`);
    at += name.length;
    const isSvg = inSvg || name === "svg";
    const attrs = name ? attributes(isSvg) : "";
    space();
    const open = name ? `<${name}${attrs}>` : "";
    if (source.startsWith("/>", at)) {
      at += 2;
      return VOID_TAGS.has(name) ? open : `${open}</${name}>`;
    }
    if (source[at] !== ">") fail(`<${name}> is not closed`);
    at += 1;
    const inside = children(depth, isSvg);
    take("</");
    space();
    const end = /^[A-Za-z][\w.:-]*/.exec(source.slice(at, at + 100))?.[0] ?? "";
    if (end !== name) fail(`<${name}> ends with </${end}>`);
    at += end.length;
    space();
    take(">");
    return name ? (VOID_TAGS.has(name) ? open : `${open}${inside}</${name}>`) : inside;
  };
  const children = (depth: number, inSvg: boolean): string => {
    let html = "";
    for (;;) {
      const end = source.slice(at).search(/[<{]/);
      if (end < 0) return fail("an element is not closed");
      html += escapeText(decodeEntities(lines(source.slice(at, at + end))));
      at += end;
      if (source.startsWith("</", at)) return html;
      if (source[at] === "<") {
        html += element(depth + 1, inSvg);
        continue;
      }
      const start = at;
      at += 1;
      space();
      if (source[at] === "}") {
        // Only a comment, or nothing at all.
        at += 1;
        continue;
      }
      if (source[at] === "<") fail("an element in {...} depends on the running program", "value", "{<...>}");
      at = start;
      const value = braced();
      if (value !== null && typeof value === "object") fail("an object cannot be shown");
      if (typeof value === "string" || typeof value === "number") html += escapeText(String(value));
    }
  };

  space();
  if (source[at] !== "<") fail("there is no element in the code");
  const html = element(0, false);
  space();
  // Several elements side by side have no common parent in JSX. In a snippet that is fine.
  let more = "";
  while (source[at] === "<" && /[A-Za-z>]/.test(source[at + 1] ?? "")) {
    more += element(0, false);
    space();
  }
  return html + more;
}

/** Where the JSX of a component begins, or of a snippet that is only JSX. */
function startOf(source: string): number {
  const first = /\S/.exec(source)?.index ?? 0;
  if (source[first] === "<") return first;
  const returned = /(?:\breturn\b|=>)\s*\(?\s*(?=<[A-Za-z>])/.exec(source);
  return returned ? returned.index + returned[0].length : source.length;
}

/** The index of the quote that closes the one at `start`. */
function closing(source: string, start: number): number {
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === "\\") i += 1;
    else if (source[i] === source[start]) return i;
  }
  return source.length;
}

/** Text between tags as JSX reads it: line breaks with the blanks around them are only there for the eye. */
function lines(text: string): string {
  const parts = text.split(/\r?\n/);
  if (parts.length === 1) return text;
  return parts.map((part, i) => (i === 0 ? part.trimEnd() : i === parts.length - 1 ? part.trimStart() : part.trim())).filter(Boolean).join(" ");
}

/** Whether code is meant as JSX and not as HTML. */
export const looksLikeJsx = (source: string): boolean => /<>|<\/>|\s[\w:-]+=\{|\bclassName=|\{\/\*|\breturn\s*\(\s*<|=>\s*\(?\s*</.test(source);
