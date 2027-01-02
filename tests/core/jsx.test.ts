import { describe, expect, it } from "vitest";
import { importHtml } from "../../src/core/importHtml.ts";
import { guessJsx, JsxError, jsxToHtml } from "../../src/core/jsx.ts";

const problem = (source: string): JsxError => {
  try {
    jsxToHtml(source);
  } catch (error) {
    if (error instanceof JsxError) return error;
    throw error;
  }
  throw new Error("It was read");
};

describe("jsxToHtml", () => {
  it("reads written values: style objects, texts, numbers, fragments and elements that close themselves", () => {
    expect(jsxToHtml('<div className="p-4" style={{ marginTop: 8, zIndex: 2, "--gap": 4, backgroundColor: \'#fff\', lineHeight: 1.5 }} />')).toBe('<div class="p-4" style="margin-top:8px;z-index:2;--gap:4;background-color:#fff;line-height:1.5"></div>');
    expect(jsxToHtml('<><p>One{" "}<b>two</b></p><img alt={"A \\"b\\""} src="x" /></>')).toBe('<p>One <b>two</b></p><img alt="A &quot;b&quot;" src="x">');
    expect(jsxToHtml('<svg viewBox="0 0 8 8" strokeWidth={2}><path strokeLinecap="round" d="M0 0h8"/></svg>')).toBe('<svg viewBox="0 0 8 8" stroke-width="2"><path stroke-linecap="round" d="M0 0h8"></path></svg>');
    expect(jsxToHtml("<label htmlFor='a'>\n  Name &amp; {`place`}\n  {/* note */}\n  {null}{false}{12}\n</label>")).toBe('<label for="a">Name &amp; place12</label>');
  });

  it("finds the JSX in a component and leaves out what only matters when it runs", () => {
    const source = 'import { useState } from "react";\nexport function Card() {\n  const [open, setOpen] = useState(false);\n  return (\n    <section key="a" className="card">\n      <button type="button" onClick={() => { setOpen(!open); log("}"); }} disabled>Open</button>\n    </section>\n  );\n}';
    expect(jsxToHtml(source)).toBe('<section class="card"><button type="button" disabled="">Open</button></section>');
  });

  it("never guesses a value that only the program knows, and says where it is", () => {
    for (const [source, words] of [
      ["<p>{name}</p>", "{name} depends"], ["<p>\n  {items.map((i) => <b>{i}</b>)}\n</p>", "{items.map((i) => <b>{i} depends"], ["<p>{open && <b/>}</p>", "{open && <b/>} depends"], ["<p>{1 + 1}</p>", "{1 + 1} depends"], ["<div {...rest} />", "passes on values"],
      ["<div className={cx('a')} />", "{cx('a')} depends"], ["<div style={{ width: w }} />", "{w} depends"], ["<p>{`a ${b}`}</p>", "${...}"], ["<Card />", "<Card> is a component"], ["<a.b />", "<a.b> is a component"], ["<div>", "not closed"], ["<div></p>", "ends with </p>"], ["const a = 1;", "no element"],
      ["<p>{<b/>}</p>", "an element in {...}"], ["<p title={{ a: 1 }} />", "takes a text"], ["<p>{globalThis}</p>", "{globalThis} depends"], ["<p>{\"a\".length}</p>", "depends"], ["<p>{1.5.toFixed()}</p>", "depends"],
    ] as const) expect([source, problem(source).message]).toEqual([source, expect.stringContaining(words)]);
    expect(problem("<div>\n  <p>\n    {name}\n  </p>\n</div>").line).toBe(3);
  });

  it("passes what it reads to the same checks as HTML", () => {
    const { nodes, dropped } = importHtml(jsxToHtml('<div onClick={steal} style={{ background: "url(https://evil.example/x)", color: "red" }}><script>alert(1)</script><a href={"javascript:alert(1)"}>x</a>{"<img src=x onerror=alert(1)>"}</div>'));
    expect(JSON.stringify(nodes)).not.toMatch(/evil|alert\(1\)<|"href"/);
    expect(nodes[0]!.styles).toMatchObject({ color: "red" });
    expect(JSON.stringify(nodes)).toContain("<img src=x onerror=alert(1)>");
    expect(dropped.length).toBeGreaterThan(1);
  });

  it("gives up on hostile code quickly", () => {
    const start = performance.now();
    for (const source of ["<div>".repeat(50_000), `<p>${"{".repeat(50_000)}`, `<p a={${'"'.repeat(50_001)}`, `<p style={${"{a:".repeat(5000)}`, `<p onClick={${"{".repeat(100_000)}`, `<p>${"a{/* */}".repeat(20_000)}</p>`.slice(0, -4)]) expect(problem(source)).toBeInstanceOf(JsxError);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(({} as { a?: unknown }).a).toBeUndefined();
    expect(jsxToHtml('<p style={{ "__proto__": "x", color: "red" }} />')).toContain("color:red");
  });

  it("tells JSX from HTML, whatever stands in comments, scripts and style sheets", () => {
    for (const source of ["<><p/></>", "<p a={1}/>", "{/* Hero */ }\n<p/>", "// Hero\n<p/>", "export function A() {\n  return <p>x</p>;\n}", 'import { a } from "b";\n<p/>']) expect([source, guessJsx(source)]).toEqual([source, "certain"]);
    for (const source of ["const A = () => <p/>", "return (\n <p/>)", "return (\n // note\n <p/>)", "(<p/>)", "if (!x) return <p>x</p>", "root.render(<p>x</p>)", '<svg strokeWidth="2"/>', '<div className="a"/>', '<div className="p-4">Hi<br>there</div>', '<p>Hi{" "}<b>x</b></p>']) expect([source, guessJsx(source)]).toEqual([source, "possible"]);
    for (const source of ['<div class="a">{{name}}</div>', "<p>a = b</p>", '<img src="x" alt="a=b">', "<p>Set key={value} in the file</p>", "<html><head><script>document.documentElement.className='js'</script></head><p>x</p></html>", "<script>var a={b:1}</script><p>x</p>",
      "<style>.a{/* x */color:red}</style><p>x</p>", "<!-- <p a={1}/> --><p>x</p>", "Please return <b>today</b>", "let me <b>know</b>", "just words", '<p>{"a":1}</p>', '<p>The set {"a"} has one member</p>', '<p>{{ "now" }}</p>', '<p>{{ " " }}</p>']) expect([source, guessJsx(source)]).toEqual([source, "none"]);
  });

  it("never picks one of several pieces, and leaves nothing out of a snippet", () => {
    for (const [source, line] of [
      ['const Icon = () => <svg viewBox="0 0 8 8"/>;\nexport function Card() { return (<main className="a">Card</main>) }', 2], ["function A() {\n  if (!open) return <p>Closed</p>;\n  return (\n    <main>Open</main>\n  );\n}", 4],
    ] as const) expect(problem(source)).toMatchObject({ kind: "several", line });
    expect(problem('const list = <ul className="a">{[1, 2].map(() => <li>Row</li>)}</ul>;')).toMatchObject({ kind: "value" });
    expect(jsxToHtml('<header className="a">A</header>\n{/* Main */}\n<main className="b">B</main>;')).toBe('<header class="a">A</header><main class="b">B</main>');
    expect(problem('<h1 className="p-4">A</h1>{name}<p>B</p>')).toMatchObject({ kind: "value", part: "{name}" });
    expect(jsxToHtml("<h1>A</h1> and {2}")).toBe("<h1>A</h1> and 2");
    expect(problem("<p>a</p></div>").kind).toBe("code");
    // What only looks like JSX in the code around it is passed over.
    expect(jsxToHtml("// return <b>no</b>\nconst text = `a ${`<i>${b}</i>`} <b>no</b>`, less = a <b, map = new Map<string, number>(), quote = /[/'\"]/g;\nexport default function A() { return <p>Yes</p>; }")).toBe("<p>Yes</p>");
  });

  it("takes an element out of code only if nothing around it gets lost", () => {
    for (const source of ["const A = () => (\n  <p>x</p>\n);\nexport default A;", "export default memo(function A() { return <p>x</p>; });", "const A = forwardRef((props, ref) => <p>x</p>, isSame);", "root.render(<p>x</p>)", "function A<T,>(a: T) {\n  return (\n    // note\n    <p>x</p>\n  );\n}", "const A = <T,>(a: T) => { const b = a < 2; return <p>x</p> }", "const a = <p>x</p>\nconst b = 1", "if (a) { return <p>x</p> }\nreturn null", "const a = <p>x</p>;\nset(a);", "export const a = <p>x</p> as any;\nenum B { c }", "const A = forwardRef<HTMLDivElement, Props<T>>((props, ref) => <p>x</p>, isSame);", 'createRoot(document.getElementById("a")).render(<p>x</p>);']) {
      expect([source, jsxToHtml(source)]).toEqual([source, "<p>x</p>"]);
    }
    for (const [source, part] of [["const rows = [1, 2].map((i) => <li>Row</li>);", "map(...)"], ["const rows = a.map((i) => { return <li>Row</li>; });", "map(...)"], ['const a = open ? <p>One</p> : "Two words";', "... ? ... : ..."], ["const a = open && <p>One</p>;", "... && ..."], ["const a = [<p>One</p>];", "[...]"], ["const a = { b: <p>One</p> };", "...: ..."], ["const a = (b)(<p>One</p>);", "(...)"], ["const a = <p>One</p> || b", "... || ..."]] as const) {
      expect([source, problem(source).kind, problem(source).part]).toEqual([source, "value", part]);
    }
    for (const source of ['(<a href="#x">docs</a>) Install it<br>and run', "Home => <b>Products</b> => Shoes", "return <b>today</b> or tomorrow", "return <b>today</b>\nor tomorrow", "let x = <b>5</b> apples", '(<a href="#x">docs</a>), install it<br>and run', "(<b>Beta</b>); new feature", "Home => <b>Products</b>, Shoes", "return <b>today</b>, or tomorrow", "(<b>Beta</b>)\ntry again later", "(<b>Beta</b>)\nCall (555) 123", '<DIV className="p-4">x</DIV>', "<p className=\"a\">{{ name }}</p>"]) expect([source, guessJsx(source) === "certain", problem(source).kind]).toEqual([source, false, "code"]);
  });

  it("passes over handlers whole, with the comments, texts and patterns in them", () => {
    const button = (code: string, label: string) => `<button onClick={${code}}>${label}</button>`;
    for (const code of ["() => { go(); /* don't wait */ }", "() => {\n  // don't wait }\n  go();\n}", "(e) => set(e.target.value.replace(/'/g, \"\"))", "() => set(`a ${b ? `}${c}` : \"{\"} d`)", "() => show(<p>don't {x}</p>)", "() => a / 2 > b / 3", "() => set(/[}/]/)"]) {
      expect(jsxToHtml(`<div className="a">${button(code, "Save")}<p>Text</p>${button(code, "Delete")}</div>`)).toBe('<div class="a"><button>Save</button><p>Text</p><button>Delete</button></div>');
    }
  });

  it("reads attributes as React does", () => {
    for (const [source, html] of [
      ['<p className="flex\n  p-4" title="C:\\new\\table" data-a="\\d+">x</p>', '<p class="flex p-4" title="C:\\new\\table" data-a="\\d+">x</p>'],
      ["<i aria-hidden aria-expanded={false} aria-pressed={true} hidden={false} disabled=\"\" />", '<i aria-hidden="true" aria-expanded="false" aria-pressed="true"></i>'],
      ["<textarea defaultValue=\"Hello {x}\" rows={2} />", '<textarea rows="2">Hello &#123;x&#125;</textarea>'], ['<div dangerouslySetInnerHTML={{ __html: "<b>Hi</b>" }} />', "<div><b>Hi</b></div>"],
      ['<div dangerouslySetInnerHTML={{ __html: "a <!-- b --> <style>p{}</style> 1 < 2 <i title=\'>\'>c</i>" }} />', "<div>a <!-- b --> <style>p{}</style> 1 < 2 <i title='>'>c</i></div>"],
      ["<p>&alpha;&Omega; &rArr; &rarr; caf&eacute;</p>", "<p>αΩ ⇒ → café</p>"], ["<p>a</p> caf&eacute;", "<p>a</p> café"],
      ["<div style={{ gridColumnStart: 2, gridRowEnd: 3, gridArea: 1, columns: 2, width: 2 }} />", '<div style="grid-column-start:2;grid-row-end:3;grid-area:1;columns:2;width:2px"></div>'],
      ["<p>Caf&eacute; &laquo;x&raquo; &frac12; &deg; {\"{ user.getName() }\"}</p>", "<p>Café «x» ½ ° &#123; user.getName() &#125;</p>"], ["<React.Fragment key=\"a\"><p/></React.Fragment>", "<p></p>"], ["<p constructor=\"a\" />", '<p constructor="a"></p>'], ["<p>{\"a\\0b\\bc\"}</p>", "<p>a\0b\bc</p>"],
    ] as const) expect([source, jsxToHtml(source)]).toEqual([source, html]);
    for (const code of ["x <!-- y", "<script>a", "<style>p{}", "x <i title=\"'", "x <i", "<plaintext>a"]) expect(problem(`<div><i dangerouslySetInnerHTML={{ __html: ${JSON.stringify(code)} }} /><p>after</p></div>`).kind).toBe("code");
    for (const [source, part] of [["<p>{True}</p>", "{True}"], ["<p>{\n  1 + 1\n}</p>", "{1 + 1}"], ["<p style={{ color }} />", "{color}"], ["<div dangerouslySetInnerHTML={{ __html: html }} />", "{html}"]] as const) expect(problem(source)).toMatchObject({ kind: "value", part });
  });

  it("takes time that grows with the code and not faster", () => {
    const blanks = " ".repeat(400_000);
    const start = performance.now();
    for (const source of [`<p>=>${blanks}x</p>`, `return ${blanks}x`, `const a =${blanks}x <b`, `<p className="a">${"{'".repeat(100_000)}</p>`, `<p a=${blanks}>`, `${"/* */".repeat(80_000)}<p/>`, `const a = ${"`${".repeat(50_000)}<p/>`, `const a = ${"/a".repeat(100_000)}<p/>`, `const a = ${"/[".repeat(200_000)}<p/>`, `<p onClick={${"\\'".repeat(200_000)}`, `const a = ${"([".repeat(100_000)}<p/>`, `<p dangerouslySetInnerHTML={{ __html: "${"<script>".repeat(50_000)}" }}/>`]) {
      guessJsx(source);
      try { jsxToHtml(source); } catch (error) { expect(error).toBeInstanceOf(JsxError); }
    }
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
