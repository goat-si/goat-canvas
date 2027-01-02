export interface HtmlElement {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: HtmlChild[];
}
export type HtmlChild = HtmlElement | string;

export const VOID_TAGS = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const RAW_TEXT = new Set("script style iframe noembed noframes noscript xmp plaintext textarea title".split(" "));
const BLOCKS = new Set(
  "address article aside blockquote div dl fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr main nav ol p pre section table ul".split(" "),
);
const CLOSES = new Map<string, readonly string[]>(Object.entries({
  li: ["li"], dt: ["dt", "dd"], dd: ["dt", "dd"], tr: ["tr", "td", "th"], td: ["td", "th"], th: ["td", "th"], option: ["option"],
  tbody: ["thead", "tbody", "tr", "td", "th"], thead: ["tbody", "tr", "td", "th"],
}));
/** `<use-layer name="Rail"/>` stands for a layer that the document already has. */
export const USE_TAG = "use-layer";
/** Deeper elements become neighbours. The sanitizer allows less, so it still reports them. */
const DEEPEST = 100;
const SCOPE = new Set("ul ol dl table svg button".split(" "));

const SVG_CASE = new Map(
  `linearGradient radialGradient clipPath textPath viewBox preserveAspectRatio gradientUnits gradientTransform patternUnits
  patternContentUnits patternTransform clipPathUnits maskUnits maskContentUnits markerWidth markerHeight markerUnits refX refY
  stdDeviation spreadMethod pathLength foreignObject animateTransform animateMotion feImage feGaussianBlur feOffset feBlend
  feColorMatrix feComposite feFlood feMerge feMergeNode feDropShadow feMorphology filterUnits primitiveUnits`
    .split(/\s+/).map((name) => [name.toLowerCase(), name]),
);
export const svgCase = (name: string) => SVG_CASE.get(name.toLowerCase()) ?? name.toLowerCase();

const ENTITIES = new Map(Object.entries({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", hellip: "\u2026",
  mdash: "\u2014", ndash: "\u2013", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", bull: "\u2022", middot: "\u00b7",
  rarr: "\u2192", larr: "\u2190", uarr: "\u2191", darr: "\u2193", times: "\u00d7", check: "\u2713", euro: "\u20ac", pound: "\u00a3", yen: "\u00a5",
  colon: ":", tab: "\t", newline: "\n", lpar: "(", rpar: ")", sol: "/", bsol: "\\",
}));

/** More names, which count only with their semicolon, so that `?a=1&sect=2` in an address stays as it is. The first line stands for the signs from 161 on. */
const MORE_ENTITIES = new Map([
  ...`iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml`
    .split(" ").map((name, i) => [name, String.fromCharCode(161 + i)] as const),
  ...`Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega`.split(" ").flatMap((name, i) => [[name, String.fromCharCode(913 + i)], [name.toLowerCase(), String.fromCharCode(945 + i)]] as const),
  ...Object.entries({
    sigmaf: "\u03c2", rArr: "\u21d2", lArr: "\u21d0", hArr: "\u21d4", Dagger: "\u2021", Prime: "\u2033", hearts: "\u2665", spades: "\u2660", clubs: "\u2663", diams: "\u2666", radic: "\u221a", sum: "\u2211", part: "\u2202", empty: "\u2205", equiv: "\u2261", sim: "\u223c", loz: "\u25ca",
    infin: "\u221e", ne: "\u2260", le: "\u2264", ge: "\u2265", asymp: "\u2248", minus: "\u2212", harr: "\u2194", sbquo: "\u201a", bdquo: "\u201e", lsaquo: "\u2039", rsaquo: "\u203a",
    dagger: "\u2020", permil: "\u2030", prime: "\u2032", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", zwj: "\u200d", zwnj: "\u200c", OElig: "\u0152", oelig: "\u0153", Scaron: "\u0160", scaron: "\u0161",
  }),
]);

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]*));?/gi, (whole, hex, dec, name) => {
    if (name) return ENTITIES.get(name) ?? (String(whole).endsWith(";") ? MORE_ENTITIES.get(name) : undefined) ?? ENTITIES.get(String(name).toLowerCase()) ?? whole;
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}

const ATTRIBUTE = /([^\s"'<>/=\u0000]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function readTag(source: string, start: number): { end: number; body: string } | null {
  let quote = "";
  for (let i = start; i < source.length; i += 1) {
    const char = source[i]!;
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === ">") return { end: i, body: source.slice(start, i) };
  }
  return null;
}

/**
 * A small forgiving HTML reader. It never touches a DOM, and its output is data that still has to pass the sanitizer.
 * Text inside script-like elements is skipped, not returned.
 */
export function parseHtml(source: string): HtmlChild[] {
  const lower = source.toLowerCase();
  const root: HtmlElement = { tag: "#root", attrs: {}, children: [] };
  const stack: HtmlElement[] = [root];
  const top = () => stack[stack.length - 1]!;
  const inSvg = () => stack.some((element) => element.tag === "svg");
  const addText = (text: string) => {
    if (text) top().children.push(decodeEntities(text));
  };
  const closeOpen = (names: readonly string[]) => {
    for (let i = stack.length - 1; i > 0; i -= 1) {
      if (names.includes(stack[i]!.tag)) {
        stack.length = i;
        i = stack.length;
      } else if (SCOPE.has(stack[i]!.tag)) return;
    }
  };
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    if (open < 0) {
      addText(source.slice(at));
      break;
    }
    addText(source.slice(at, open));
    if (source.startsWith("<!--", open)) {
      const end = source.indexOf("-->", open + 4);
      at = end < 0 ? source.length : end + 3;
      continue;
    }
    const next = source[open + 1] ?? "";
    if (next === "!" || next === "?") {
      const end = source.indexOf(">", open);
      at = end < 0 ? source.length : end + 1;
      continue;
    }
    if (!/[a-z/]/i.test(next)) {
      addText("<");
      at = open + 1;
      continue;
    }
    const tag = readTag(source, open + 1);
    if (!tag) break;
    at = tag.end + 1;
    const closing = tag.body.startsWith("/");
    const body = closing ? tag.body.slice(1) : tag.body;
    const rawName = /^[^\s/>]+/.exec(body)?.[0] ?? "";
    const name = inSvg() || rawName.toLowerCase() === "svg" ? svgCase(rawName) : rawName.toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]!.tag.toLowerCase() === name.toLowerCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const svg = inSvg() || name === "svg";
    const attrs: Record<string, string> = {};
    for (const [, key, double, single, plain] of body.slice(rawName.length).matchAll(ATTRIBUTE)) {
      const attr = svg ? svgCase(key!) : key!.toLowerCase();
      if (!(attr in attrs)) attrs[attr] = decodeEntities(double ?? single ?? plain ?? "");
    }
    if (!svg) {
      const closes = CLOSES.get(name);
      if (closes) closeOpen(closes);
      if (BLOCKS.has(name) && top().tag === "p") stack.pop();
    }
    const element: HtmlElement = { tag: name, attrs, children: [] };
    top().children.push(element);
    if (RAW_TEXT.has(name)) {
      const end = lower.indexOf(`</${name}`, at);
      const text = source.slice(at, end < 0 ? source.length : end);
      if (name === "textarea") element.children.push(decodeEntities(text));
      const close = end < 0 ? -1 : source.indexOf(">", end);
      at = close < 0 ? source.length : close + 1;
      continue;
    }
    // A reference to a layer closes itself like a shape does. Otherwise it would swallow everything behind it.
    if (VOID_TAGS.has(name) || ((svg || name === USE_TAG || top().tag === USE_TAG) && /\/\s*$/.test(body))) continue;
    if (stack.length <= DEEPEST) stack.push(element);
  }
  return root.children;
}
