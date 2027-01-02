import { describe, expect, it } from "vitest";
import { importHtml } from "../../src/core/importHtml.ts";
import { JsxError, jsxToHtml, looksLikeJsx } from "../../src/core/jsx.ts";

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

  it("tells JSX from HTML", () => {
    for (const source of ['<div className="a"/>', "<><p/></>", "<p a={1}/>", "const A = () => <p/>", "return (\n <p/>)"]) expect(looksLikeJsx(source)).toBe(true);
    for (const source of ['<div class="a">{{name}}</div>', "<p>a = b</p>", '<img src="x" alt="a=b">']) expect(looksLikeJsx(source)).toBe(false);
  });
});
