import { escapeAttr, escapeText } from "./codegen.ts";
import { toKebab, UNITLESS } from "./css.ts";
import { decodeEntities, VOID_TAGS } from "./html.ts";
import { detectJsxSyntax } from "./importHtml.ts";
import { isAllowedTag } from "./sanitizer.ts";

/**
 * What stands in the way: a value that only the running program knows, a component of the program, a second piece of JSX, or code
 * that cannot be read.
 */
export type JsxProblem = "value" | "component" | "several" | "code";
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
const ATTRIBUTES = new Map(Object.entries({ className: "class", htmlFor: "for", defaultValue: "value", defaultChecked: "checked", readOnly: "readonly", colSpan: "colspan", rowSpan: "rowspan", dateTime: "datetime", xlinkHref: "href" }));
/** Drawing attributes that keep their capital letters in SVG. All others are written with hyphens there. */
const KEPT = /^(viewBox|preserveAspectRatio|gradientUnits|gradientTransform|spreadMethod|pattern(Units|ContentUnits|Transform)|clipPathUnits|mask(Units|ContentUnits)|marker(Width|Height|Units)|ref[XY]|pathLength|stdDeviation|filterUnits|primitiveUnits|textLength|lengthAdjust|startOffset)$/;
/** They say how the code behaves and nothing about a still picture. */
const IGNORED = /^(key|ref|on[A-Z]\w*|suppress\w+)$/;
/** Attributes whose `true` and `false` are words. For all others `false` means that they are not there. */
const WORDED = /^(aria-.*|data-.*|contentEditable|draggable|spellCheck)$/;
/** Attributes that are there or not. An empty text means not. */
const FLAGS = /^(disabled|hidden|checked|defaultChecked|readOnly|required|multiple|selected|open|autoFocus|inert|reversed)$/;
/** Numbers that are counts and no lengths. For `columns` the tools go on reading a length. */
const COUNTS: ReadonlySet<string> = new Set([...UNITLESS, "columns"]);
const FRAGMENTS: ReadonlySet<string> = new Set(["", "Fragment", "React.Fragment"]);
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", v: "\v", f: "\f", 0: "\0", "\n": "" };

/** Words after which a value begins. After any other word a `<` compares, and a `/` divides. */
const OPENERS = new Set("return default yield await typeof case else do in of void delete throw new from import".split(" "));
const WORD = /[\w$]+/y;

/** The index after the quote that closes the one at `start`. If the line ends first, it is an apostrophe, and the result the end of the line as a negative number. */
function textEnd(source: string, start: number): number {
  let i = start + 1;
  for (; i < source.length && source[i] !== "\n"; i += 1) {
    if (source[i] === "\\") i += 1;
    else if (source[i] === source[start]) return i + 1;
  }
  return -i;
}

/** The index after the search pattern that begins at `start`. If the line ends first, its end as a negative number. */
function patternEnd(source: string, start: number): number {
  let inSet = false;
  let i = start + 1;
  for (; i < source.length && source[i] !== "\n"; i += 1) {
    const char = source[i];
    if (char === "\\") i += 1;
    else if (char === "[") inSet = true;
    else if (char === "]") inSet = false;
    else if (char === "/" && !inSet) return i + 1;
  }
  return -i;
}
/** So often a line is searched for an end that is not there. Without a limit a long line of slashes or quotes would take time by the square of its length. */
const MAX_MISSES = 20;

/**
 * Goes through JavaScript from `from` without understanding it. Texts, comments and search patterns are passed over as one. `see`
 * gets every other sign with its index, the word or sign before it, whether that ends a value, and the number of open braces. It
 * ends the walk by answering true. The result is that index, or the length of the source.
 */
function walk(source: string, from: number, see: (index: number, before: string, afterValue: boolean, depth: number) => boolean): number {
  /** For each template text that waits for the end of a `${...}`: how many braces were open before it. */
  const waiting: number[] = [];
  let [depth, before] = [0, ""];
  let [misses, missedLine] = [0, 0];
  /** Passes over what `endOf` finds as a whole, if it ends in its line. */
  const jump = (start: number, endOf: typeof textEnd): number => {
    if (misses >= MAX_MISSES && start < missedLine) return 0;
    const end = endOf(source, start);
    if (end > 0) before = '"';
    else [misses, missedLine] = [missedLine === -end ? misses + 1 : 1, -end];
    return Math.max(0, end);
  };
  /** Passes over template text up to its end or to the next value in it. */
  const template = (start: number): number => {
    for (let i = start; i < source.length; i += 1) {
      if (source[i] === "\\") i += 1;
      else if (source[i] === "`") {
        before = '"';
        return i + 1;
      } else if (source[i] === "$" && source[i + 1] === "{") {
        waiting.push(depth);
        depth += 1;
        before = "{";
        return i + 2;
      }
    }
    return source.length;
  };
  for (let i = from; i < source.length;) {
    const char = source[i]!;
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (source.startsWith("//", i) || source.startsWith("/*", i)) {
      const end = source[i + 1] === "/" ? source.indexOf("\n", i) : source.indexOf("*/", i + 2) + 2;
      i = end < i + 2 ? source.length : end;
      continue;
    }
    if (char === '"' || char === "'") {
      // No text begins right after a name. In the words of an element that is an apostrophe.
      i = (/[\w$]/.test(source[i - 1] ?? "") && !OPENERS.has(before) ? 0 : jump(i, textEnd)) || i + 1;
      continue;
    }
    if (char === "`") {
      i = template(i + 1);
      continue;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(source)?.[0];
    if (word) {
      before = word;
      i += word.length;
      continue;
    }
    const afterValue = /[\w$)\]"]$/.test(before) && !OPENERS.has(before);
    const end = char === "/" && !afterValue && before !== "<" && source[i + 1] !== ">" ? jump(i, patternEnd) : 0;
    if (end > 0) {
      i = end;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (waiting.at(-1) === depth) {
        waiting.pop();
        i = template(i + 1);
        continue;
      }
    }
    if (see(i, before, afterValue, depth)) return i;
    before = char;
    i += 1;
  }
  return source.length;
}

/** Where the first thing stands that is no blank and no comment of JavaScript or JSX. */
function beginning(source: string): number {
  let i = 0;
  for (;;) {
    while (/\s/.test(source[i] ?? "")) i += 1;
    const end = source.startsWith("//", i) ? source.indexOf("\n", i) + 1 : source.startsWith("/*", i) ? source.indexOf("*/", i) + 2 : source.startsWith("{/*", i) ? source.indexOf("*/", i) + 2 : 0;
    if (end <= i) return i;
    if (source[i] === "{") {
      const close = /^\s*\}/.exec(source.slice(end, end + 200));
      if (!close) return i;
      i = end + close[0].length;
      continue;
    }
    i = end;
  }
}

/** Whether a tag, comment, script or the like stays open at the end of written-out HTML. Then it would take in what follows its element. */
function reachesOut(html: string): boolean {
  const OPENING = /<!--|<\/?([a-z][a-z0-9]*)/gi;
  for (let match = OPENING.exec(html); match; match = OPENING.exec(html)) {
    let end = OPENING.lastIndex;
    if (match[1] === undefined) end = html.indexOf("-->", end) + 3;
    else {
      // To the end of the tag, over the texts of its attributes.
      for (let quote = ""; end < html.length && (quote !== "" || html[end] !== ">"); end += 1) {
        if (quote !== "") quote = html[end] === quote ? "" : quote;
        else if (html[end] === '"' || html[end] === "'") quote = html[end]!;
      }
      end += 1;
      if (/^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|plaintext)$/i.test(match[1]) && html[match.index + 1] !== "/") {
        const close = new RegExp(`</${match[1]}\\s*>`, "gi");
        close.lastIndex = end;
        end = close.test(html) ? close.lastIndex : html.length + 1;
      }
    }
    if (end > html.length || end < match.index + 3) return true;
    OPENING.lastIndex = end;
  }
  return false;
}

/** How files begin in which JSX stands. */
const FILE = [
  String.raw`import\s*(?:[{*"']|type\b|[\w$]+\s*(?:,|from\b))`, String.raw`export\s+(?:default|const|let|function|class|async|type|interface|\{|\*)`, String.raw`(?:async\s+)?function\b\s*\*?\s*[\w$]*\s*[(<]`,
  String.raw`class\s+[A-Z]\w*\s*(?:extends\b|\{)`, String.raw`interface\s+[A-Z]`, String.raw`type\s+[A-Z]\w*\s*[=<]`, String.raw`async\s*\(`, String.raw`["']use \w+["']`,
].join("|");
/** How smaller pieces of code begin. The words of a page can begin like that, too. */
const PIECE = [
  String.raw`(?:const|let|var)\s+(?:[\w$]+|[[{][^=\n]*[\]}])\s*(?::[^=\n]*)?=`, String.raw`return\b\s*\(?\s*(?:<|\/[/*])`, String.raw`return\b[^<>\n]*(?:&&|\|\||\?)\s*\(?\s*<`, String.raw`if\s*\(`,
  String.raw`\(\s*<[A-Za-z>]`, String.raw`(?:\([^()\n]*\)|[\w$]+)\s*=>`, String.raw`[\w$.]+(?:\((?:[^()\n]|\([^()\n]*\))*\))?\.render\s*\(`,
].join("|");
const [IS_FILE, IS_PIECE] = [new RegExp(`^(?:${FILE})`), new RegExp(`^(?:${PIECE})`)];
/** How a statement begins that follows one in a smaller piece of code. Words that only go on must not look like one. */
const STATEMENT = new RegExp(`^(?:${[
  FILE, PIECE, String.raw`(?:for|while|switch)\s*\(`, String.raw`return\b\s*(?:;|$|[([{<"'\d!]|[\w$.]+\s*(?:;|\(|\n|$))`, String.raw`throw\s+new\b`, String.raw`try\s*\{`, String.raw`(?:break|continue)\s*;`, String.raw`(?:case\b[^\n]*|default\s*):`,
  String.raw`[\w$]+(?:\.[\w$]+)*(?:\(|\s*=(?![=>]))`,
].join("|")})`);
/** Names of attributes that only JSX writes like that. */
const JSX_NAMES = /<[A-Za-z][^<>]*\s(?:className|htmlFor|tabIndex|stroke(?:Width|Linecap|Linejoin|Dasharray|Opacity)|(?:fill|clip)Rule|fillOpacity)=/;

/**
 * Whether code is meant as JSX. "certain" is what HTML never holds. "possible" is what HTML from somewhere else holds too, such as
 * `className`: if it cannot be read as JSX, it is HTML.
 */
export function guessJsx(source: string): "certain" | "possible" | "none" {
  if (!/<[A-Za-z>]/.test(source)) return "none";
  const start = beginning(source);
  if (source[start] !== "<") {
    const head = source.slice(start, start + 2000);
    return IS_FILE.test(head) ? "certain" : IS_PIECE.test(head) ? "possible" : "none";
  }
  if (/\S/.exec(source)!.index !== start || detectJsxSyntax(source)) return "certain";
  // What stands in a comment, a script or a style sheet says nothing about the page.
  const page = source.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  // Braces around words can be words themselves. Braces around a blank are only written in JSX.
  return JSX_NAMES.test(page) || /(?<!\{)\{\s*(?:"\s+"|'\s+')\s*\}(?!\})/.test(page) ? "possible" : "none";
}

/** Calls that give back the element they are given, or that of the function they are given. */
const KEEPERS = /^(?:memo|forwardRef|observer|render)$/;
/** How a message shows the signs that decide about an element. */
const DECIDERS: Readonly<Record<string, string>> = { "?": "... ? ... : ...", ":": "...: ...", "&": "... && ...", "|": "... || ...", ",": "[...]" };
interface Place {
  readonly index: number;
  /** What hands the element on: nothing in the way, or the piece of code that decides about it. */
  readonly by: string | null;
  /** Whether it stands in a call that passes it on. Then a comma may follow. */
  readonly inCall: boolean;
}
/**
 * The next element in JavaScript from `from` on. It stands alone if it is returned, given a name, or given to a call that only
 * passes it on. In a list, in a condition or in any other call the program decides what becomes of it.
 */
function nextElement(source: string, from: number): Place | null {
  const open: { readonly by: string | null; readonly isCall?: boolean }[] = [];
  /** The types that are given to a call stand between its name and its bracket. */
  let typed = { end: -1, name: "" };
  /** Whether the last sign was the end of an arrow, or an equals sign that gives a name. */
  let hands = false;
  let found: Place | null = null;
  const index = walk(source, from, (i, before, afterValue) => {
    const char = source[i]!;
    const isAlone = before === "" || /^(?:return|default|[;{}])$/.test(before) || (/[>=]/.test(before) && hands);
    const inGroup = before === "(" ? open.at(-1)?.by ?? null : isAlone ? null : before;
    if (char === "<" && !afterValue && /[A-Za-z>]/.test(source[i + 1] ?? "") && !/^<[A-Z]\w*\s*(?:,|extends\b)/.test(source.slice(i, i + 80))) {
      // What a function in a call gives back belongs to the call, whatever is around it.
      const by = open.findLast((item) => item.by !== null)?.by ?? inGroup;
      found = { index: i, by: by === null ? null : DECIDERS[by] ?? by, inCall: open.some((item) => item.isCall) };
      return true;
    }
    if (char === "<" && afterValue) {
      const types = /^<[^<>()=;]*(?:<[^<>()=;]*>[^<>()=;]*)*>(?=\()/.exec(source.slice(i, i + 200))?.[0];
      if (types) typed = { end: i + types.length, name: before };
    }
    hands = char === ">" ? source[i - 1] === "=" : char === "=" && !/[=!<>]/.test(source[i - 1] ?? "");
    const callee = typed.end === i ? typed.name : afterValue ? before : null;
    if (char === "(" && callee !== null) open.push(KEEPERS.test(callee) ? { by: null, isCall: true } : { by: `${/^[\w$]+$/.test(callee) ? callee : ""}(...)` });
    else if (char === "(") open.push({ by: inGroup });
    else if (char === "[") open.push({ by: "[...]" });
    else if (char === "{") open.push({ by: null });
    else if (/[)\]}]/.test(char)) open.pop();
    return false;
  });
  return index < source.length ? found : null;
}

/**
 * Turns JSX into HTML if everything that is shown is written out in it. Nothing is ever run: the reader knows texts, numbers, `true`,
 * `false`, `null` and plain objects of them, and refuses every other expression by name and line. Around the JSX may stand the
 * component that returns it. If there is more than one piece of JSX in the code, nobody can tell which one is meant.
 */
export function jsxToHtml(source: string): string {
  let at = beginning(source);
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
  /** A value that is not written out. It is named by how it begins. */
  const unknown = (): never => {
    space();
    const part = `{${source.slice(at, at + 40).split(/[\n}]/)[0]!.trim()}}`;
    return fail(`${part} depends on the running program. Write the value itself`, "value", part);
  };

  /** A text of JavaScript. */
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
      } else text += ESCAPES[source[at]!] ?? source[at] ?? "";
    }
    at += 1;
    return text;
  };
  /** A text of an attribute. It has no escapes, may hold entities, and may go over several lines. */
  const plainText = (): string => {
    const end = source[at] === '"' || source[at] === "'" ? source.indexOf(source[at]!, at + 1) : -1;
    if (end < 0) fail("an attribute has no readable value");
    const text = source.slice(at + 1, end);
    at = end + 1;
    return decodeEntities(text.replace(/\r?\n\s*/g, " "));
  };
  const literal = (depth = 0): Literal => {
    space();
    const char = source[at] ?? "";
    if (char === '"' || char === "'" || char === "`") return quoted();
    const word = /^(?:-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|true|false|null|undefined)(?![\w$.(])/.exec(source.slice(at, at + 40))?.[0];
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
      const isQuoted = source[at] === '"' || source[at] === "'";
      const key = isQuoted ? quoted() : /^[A-Za-z_$][\w$]*/.exec(source.slice(at, at + 80))?.[0];
      if (key === undefined) return unknown();
      if (!isQuoted) at += key.length;
      space();
      if (source[at] !== ":") fail(`{${key}} depends on the running program. Write the value itself`, "value", `{${key}}`);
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
    const end = walk(source, at, (i, _before, _afterValue, depth) => source[i] === "}" && depth === 0);
    if (end >= source.length) fail("a { is not closed");
    at = end + 1;
  };
  /** A text as HTML shows it. Braces are written as entities, so that nobody takes them for code again. */
  const shown = (text: string) => escapeText(text).replace(/[{}]/g, (brace) => `&#${brace.charCodeAt(0)};`);

  const styleOf = (value: { readonly [key: string]: Literal }): string => Object.entries(value).flatMap(([key, item]) => {
    if (item === null || typeof item === "boolean") return [];
    if (typeof item === "object") return fail(`${key} takes a text or a number here`);
    const property = toKebab(key);
    return [`${property}:${typeof item === "number" && item !== 0 && !COUNTS.has(property) && !property.startsWith("--") ? `${item}px` : String(item)}`];
  }).join(";");

  /** The attributes of an element, and what some of them put into it. */
  const attributes = (tag: string, isSvg: boolean): { html: string; inside: string | null } => {
    let [html, inside] = ["", null as string | null];
    for (;;) {
      space();
      if (source[at] === "{") fail("{...} passes on values of the running program. Write the attributes out", "value", "{...}");
      const name = /^[A-Za-z_][\w:.-]*/.exec(source.slice(at, at + 100))?.[0];
      if (!name) return { html, inside };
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
        value = source[at] === "{" ? braced() : plainText();
      }
      if (IGNORED.test(name)) continue;
      if (name === "dangerouslySetInnerHTML") {
        const code = value !== null && typeof value === "object" ? value.__html : undefined;
        if (typeof code !== "string") return fail("the HTML is not written out", "value", "{__html}");
        if (reachesOut(code)) fail("the HTML does not end in its element");
        inside = code;
        continue;
      }
      if (typeof value === "boolean" && WORDED.test(name)) value = String(value);
      if (value === null || value === false || (FLAGS.test(name) && (value === "" || value === 0))) continue;
      if (typeof value === "object") {
        if (name !== "style") return fail(`${name} takes a text or a number here`);
        html += ` style="${escapeAttr(styleOf(value))}"`;
        continue;
      }
      if (tag === "textarea" && (name === "value" || name === "defaultValue")) {
        inside = shown(String(value));
        continue;
      }
      const plain = ATTRIBUTES.get(name) ?? (isSvg && !KEPT.test(name) ? toKebab(name) : name);
      html += value === true ? ` ${plain}=""` : ` ${plain}="${escapeAttr(String(value))}"`;
    }
  };

  const element = (depth: number, inSvg: boolean): string => {
    if (depth > MAX_DEPTH) fail("the code is nested too deep");
    take("<");
    space();
    const name = /^[A-Za-z][\w.:-]*/.exec(source.slice(at, at + 100))?.[0] ?? "";
    const isFragment = FRAGMENTS.has(name);
    // Old HTML wrote its tags in capitals.
    const isOldTag = name === name.toUpperCase() && isAllowedTag(name.toLowerCase());
    if (!isFragment && /^[A-Z]|\./.test(name)) fail(`<${name}> is a component of the program. Only HTML elements can be drawn`, isOldTag ? "code" : "component", `<${name}>`);
    at += name.length;
    const isSvg = inSvg || name === "svg";
    const { html, inside } = name ? attributes(name, isSvg) : { html: "", inside: null };
    space();
    const wrap = (content: string) => (isFragment ? content : VOID_TAGS.has(name) ? `<${name}${html}>` : `<${name}${html}>${inside ?? content}</${name}>`);
    if (source.startsWith("/>", at)) {
      at += 2;
      return wrap("");
    }
    if (source[at] !== ">") fail(`<${name}> is not closed`);
    at += 1;
    const content = children(depth, isSvg);
    take("</");
    space();
    const end = /^[A-Za-z][\w.:-]*/.exec(source.slice(at, at + 100))?.[0] ?? "";
    if (end !== name) fail(`<${name}> ends with </${end}>`);
    at += end.length;
    space();
    take(">");
    return wrap(content);
  };
  /** What stands in an element. A snippet reads like the inside of one, and ends with the code. */
  const children = (depth: number, inSvg: boolean, isSnippet = false): string => {
    let html = "";
    for (;;) {
      const next = source.slice(at).search(/[<{]/);
      if (next < 0 && !isSnippet) return fail("an element is not closed");
      const end = next < 0 ? source.length : at + next;
      html += shown(decodeEntities(lines(source.slice(at, end))));
      at = end;
      if (next < 0 || source.startsWith("</", at)) return html;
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
      // Two braces hold the place of a word in many kinds of templates, and can never be shown in JSX.
      if (source[at] === "{") fail("an object cannot be shown");
      if (source[at] === "<") fail("an element in {...} depends on the running program", "value", "{<...>}");
      at = start;
      const value = braced();
      if (value !== null && typeof value === "object") fail("an object cannot be shown");
      if (typeof value === "string" || typeof value === "number") html += shown(String(value));
    }
  };

  if (source[at] === "<") {
    // The comments before it are gone already, and a semicolon after it is no text.
    source = source.replace(/([>)}]\s*);\s*$/, "$1");
    const html = children(0, false, true);
    if (at < source.length) fail("an element ends that has not begun");
    return html;
  }
  const place = nextElement(source, at);
  at = place?.index ?? source.length;
  if (!place) return fail("there is no element in the code");
  if (place.by !== null) fail("the program decides what becomes of the element", "value", place.by);
  const html = element(0, false);
  const end = at;
  // Only closing signs and further statements may follow. Words that go on are no code.
  const rest = /^(?:\s|\)|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/.exec(source.slice(at))![0];
  const after = source.slice(at + rest.length, at + rest.length + 2000);
  if (/^(?:&&|\|\||[?:])/.test(after)) fail("the program decides what becomes of the element", "value", DECIDERS[after[0]!]!);
  // In a file all of it is code. What only begins like code can be the words of a page, and none of them may get lost.
  const isFile = IS_FILE.test(source.slice(beginning(source), beginning(source) + 2000));
  const goesOn = (code: string): boolean => code === "" || code[0] === "}" || isFile || STATEMENT.test(code);
  const isCode = after[0] === ";" ? goesOn(after.slice(1).replace(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/, "")) : after[0] === "," ? isFile || place.inCall
    : after === "" || after[0] === "}" || (rest.includes("\n") && goesOn(after)) || (isFile && /^(?:as|satisfies)\b/.test(after));
  if (!isCode) fail("the code does not go on after the element");
  const second = nextElement(source, end);
  if (second) {
    at = second.index;
    fail("there is a second piece of JSX", "several");
  }
  return html;
}

/** Text between tags as JSX reads it: line breaks with the blanks around them are only there for the eye. */
function lines(text: string): string {
  const parts = text.split(/\r?\n/);
  if (parts.length === 1) return text;
  return parts.map((part, i) => (i === 0 ? part.trimEnd() : i === parts.length - 1 ? part.trimStart() : part.trim())).filter(Boolean).join(" ");
}
