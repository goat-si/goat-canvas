import { describe, expect, it } from "vitest";
import { openFileHost } from "../../mcp-server/fileHost.ts";
import { after } from "../../scripts/agent-cost/after.ts";
import { best } from "../../scripts/agent-cost/before.ts";
import { SCREENS, screenHtml } from "../../scripts/agent-cost/fixture.ts";
import { meter } from "../../scripts/agent-cost/meter.ts";
import { exportInlineHtml } from "../../src/core/codegen.ts";
import { weigh } from "../../src/core/outline.ts";
import type { PictureRequest } from "../../src/core/picture.ts";
import { plainError } from "../../src/mcp/bridge.ts";
import { callForMcp, createEngine, type McpHost } from "../../src/mcp/engine.ts";

const PNG = { dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2 };
/** Six screens of a made-up inbox, with 277 layers each, as agents draw them. */
async function inbox(change: Partial<McpHost> = {}) {
  const asked: unknown[] = [];
  const host: McpHost = {
    ...(await openFileHost(null, false)),
    screenshot: async (...args) => { asked.push(args); return PNG; },
    picture: async (request: PictureRequest) => { asked.push(request); return { ...PNG, scale: 0.5 }; },
    ...change,
  };
  const engine = createEngine(host);
  const call = async (name: string, args: unknown = {}) => (await engine.call(name, args)) as any;
  const fail = (name: string, args: unknown = {}) => engine.call(name, args).then(() => { throw new Error("It worked"); }, (error) => error);
  const { created } = await call("patch_layers", { ops: SCREENS.map((screen) => ({ op: "insert", parentId: "page-1", node: { html: screenHtml(screen) } })) });
  return { host, engine, call, fail, screens: created as string[], asked };
}
const weight = (answer: unknown) => weigh(JSON.stringify(answer));

describe("short answers", () => {
  it("reads a large screen as an outline, and a small layer or an asked tree as before", async () => {
    const { call, screens: [id] } = await inbox();
    const short = await call("read_layers", { id });
    expect(weight(short)).toBeLessThanOrEqual(4000);
    expect(short).toMatchObject({ format: "outline", rev: 1, truncated: true, hint: expect.stringContaining("+N") });
    for (const part of ["nav Rail", "aside Sidebar", " main\n", "aside Details"]) expect(short.outline).toContain(part);
    // Code that walks the tree finds the same fields as with a small depth.
    expect(short.layer).toMatchObject({ id, tag: "div", styles: { display: "flex" } });
    expect(short.layer.children.map((child: any) => [child.name, child.childCount])).toEqual([["Rail", 7], ["Sidebar", 11], ["Main", 3], ["Details", 6]]);

    const tree = await call("read_layers", { id, depth: 8 });
    expect(tree).toEqual(await call("read_layers", { id, format: "tree" }));
    expect(JSON.stringify(tree).length).toBeGreaterThan(50_000);
    const row = short.layer.children[1].id;
    const small = await call("read_layers", { id: tree.layer.children[1].children[0].id });
    expect(small).toMatchObject({ format: "tree", layer: { name: "Search box", children: [{ tag: "svg" }, { text: "Search the inbox" }] } });
    expect((await call("read_layers", { id: row, styles: true, maxChars: 900 })).outline).toMatch(/^n\w+ aside(\+\d+)? \{width:300px/);
    expect((await call("read_layers", { id, format: "html" })).html.length).toBeGreaterThan(30_000);
  });

  it("keeps every read below its limit on a full page, also in Korean, and says what is missing", async () => {
    const { call } = await inbox();
    const [rows, columns] = [8, 12];
    await call("patch_layers", { ops: Array.from({ length: rows * columns }, (_, i) => ({ op: "insert", parentId: "page-1", node: { html: `<div data-name="결제 화면 ${i}" style="left:${i * 100}px"><p>주문 내용을 확인해 주세요 ${i}</p></div>` } })) });
    await call("patch_tokens", { ops: Array.from({ length: 200 }, (_, i) => ({ op: "upsert", name: `color-shade-${i}`, value: `#${(i + 4096).toString(16).padStart(6, "0")}` })) });
    const { layers } = await call("find_layers", { query: "주문", limit: 100 });
    expect(layers).toHaveLength(96);
    const ids = layers.map((layer: { id: string }) => layer.id);
    const answers: Record<string, any> = {
      page: await call("read_layers", { id: "page-1" }), frames: await call("list_frames"), found: await call("find_layers", { query: "주문" }),
      tokens: await call("list_tokens"), styles: await call("read_styles", { ids }), sizes: await call("measure_layers", { ids }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      expect([name, weight(answer) <= 4000]).toEqual([name, true]);
      expect(answer).toMatchObject({ truncated: true, hint: expect.any(String) });
    }
    // What is not whole does not stand where the whole used to stand.
    expect(answers.frames).not.toHaveProperty("frames");
    expect(answers.found).toMatchObject({ total: 96, frames: 96 });
    expect([...Object.keys(answers.styles.styles), ...answers.styles.omitted]).toEqual(ids);

    const seen: string[] = [];
    for (let cursor: string | undefined, first = true; first || cursor; first = false) {
      const page = await call("list_frames", cursor ? { cursor } : {});
      seen.push(...page.lines.split("\n").map((line: string) => line.split(" ")[0]!));
      cursor = page.nextCursor;
    }
    expect(new Set(seen).size).toBe(102);
    expect(seen).toHaveLength(102);
    const { frames } = await call("list_frames", { full: true });
    expect(frames.map((frame: { id: string }) => frame.id)).toEqual(seen);
    expect(frames[0]).toMatchObject({ pageId: "page-1", layers: 277, hidden: false, locked: false });
  });

  it("keeps the selection and the list of pages short, and gives all of them if asked", async () => {
    let selection: string[] = [];
    const { call, fail, host, screens: [id] } = await inbox({ getSelection: () => selection });
    selection = [id!];
    const one = await call("read_selection");
    expect(one.selection).toEqual([expect.objectContaining({ id, kind: "frame", name: "Inbox" })]);
    expect(one).not.toHaveProperty("truncated");
    selection = Object.values(host.getDoc().nodes).filter((node) => node.parentId === id || host.getDoc().nodes[node.parentId ?? ""]?.parentId === id).map((node) => node.id);
    expect(selection.length).toBeGreaterThan(25);
    selection = [...selection, ...Object.keys(host.getDoc().nodes).filter((item) => !selection.includes(item)).slice(0, 300)];
    const many = await call("read_selection");
    expect(weight(many)).toBeLessThanOrEqual(4000);
    expect(many).toMatchObject({ total: selection.length, truncated: true, hint: expect.stringContaining("full") });
    expect(many).not.toHaveProperty("selection");
    expect(many.lines.split("\n").map((line: string) => line.split(" ")[0])).toEqual(selection.slice(0, many.lines.split("\n").length));
    expect((await call("read_selection", { full: true })).selection.map((row: { id: string }) => row.id)).toEqual(selection);

    expect((await call("list_frames")).pages).toHaveLength(1);
    await call("patch_pages", { ops: Array.from({ length: 90 }, (_, i) => ({ op: "create", name: `A page with a name of some length ${i}` })) });
    const listed = await call("list_frames");
    expect(weight(listed)).toBeLessThanOrEqual(4000);
    expect(listed).not.toHaveProperty("pages");
    expect(listed).toMatchObject({ pagesTotal: 91, pageLines: expect.stringMatching(/^page-1 \(6\) open /), truncated: true, hint: expect.stringContaining("gives pages as a list") });
    expect(await call("patch_pages", { ops: [{ op: "rename", pageId: "page-1", name: "First" }] })).toMatchObject({ pagesTotal: 91, truncated: true, hint: expect.stringContaining("list_frames") });
    // An artboard can have the sign of a name that stands for a layer of the batch.
    await call("patch_layers", { ops: [{ op: "rename", nodeId: id, name: "@home" }] });
    expect(await fail("patch_layers", { ops: [{ op: "delete", find: { tag: "span", in: "@home", nth: 1 } }] })).toMatchObject({ code: "invalid_args", details: { path: "patch_layers.expectedRev" } });
    const nth = (first: object) => ({ ops: [first, { op: "update", find: { tag: "span", in: "@s", nth: 1 }, styles: { gap: 1 } }] });
    // A name for a layer that was there before says nothing about what is in it now.
    expect(await fail("patch_layers", nth({ op: "rename", nodeId: id, name: "Home", as: "s" }))).toMatchObject({ code: "invalid_args" });
    expect(await fail("patch_layers", nth({ op: "replace", nodeId: host.getDoc().nodes[id!]!.children[0], node: { html: `<use-layer id="${host.getDoc().nodes[id!]!.children[0]}"/>` }, as: "s" }))).toMatchObject({ code: "invalid_args" });
    expect(await call("patch_layers", nth({ op: "duplicate", nodeId: id, as: "s" }))).toMatchObject({ applied: 2 });
    expect((await call("list_frames", { full: true })).pages).toHaveLength(91);
  });

  it("finds the same drawing under other names and sizes", async () => {
    const { call, screens: [id] } = await inbox();
    const bell = (await call("find_layers", { query: "Icon people", frameId: id, limit: 1 })).layers[0];
    const { total, byFrame } = await call("find_layers", { like: bell.id });
    // One in the rail at 20 px, one in the sidebar, four messages and one fact at 16 px.
    expect([total, byFrame[id!].count]).toEqual([42, 7]);
  });
});

describe("edits without a read before them", () => {
  it("says which layer was meant, and refuses a name that fits several with a list to choose from", async () => {
    const { call, fail, host, screens } = await inbox();
    const before = host.getDoc();
    const error = await fail("patch_layers", { ops: [{ op: "update_text", find: "Title", text: "Hello" }] });
    expect(host.getDoc()).toBe(before);
    expect(error).toMatchObject({ code: "ambiguous", details: { opIndex: 0, total: 6, matches: expect.any(Array) } });
    expect(error.details.matches[0]).toMatchObject({ path: "Inbox / Main / Head / Title", text: "Invoice for the March order" });
    expect(error.message).toContain("Nothing was applied");
    // GOAT cuts the error of an app after 1,000 characters.
    const name = "A very long name of a layer that somebody has written down ".repeat(2);
    await call("patch_layers", { ops: screens.map((id) => ({ op: "rename", find: { name: "State", in: id }, name })) });
    const long = plainError(await fail("patch_layers", { ops: [{ op: "update_text", find: { name: name.slice(0, 90), tag: "span" }, text: "Hello" }] }));
    expect(long.message.length).toBeLessThan(1000);
    expect(JSON.parse(long.message.slice(long.message.indexOf(" {\"opIndex")))).toMatchObject({ total: 6 });
    await call("patch_layers", { ops: [{ op: "rename", find: { name }, all: true, name: "State" }] });
    const answer = await call("patch_layers", { ops: [{ op: "update_text", find: { name: "Title", in: "Inbox, late" }, text: "Hello" }], expectedRev: 3 });
    expect(answer).toMatchObject({ found: [{ op: 0, id: error.details.matches[3].id, name: "Title", in: "Inbox, late" }], rev: { [screens[3]!]: 4 } });
    // Counting is only safe in a list that is as it was read.
    const nth = [{ op: "delete", find: { name: "Message", in: "Inbox", nth: 2 } }];
    expect(await fail("patch_layers", { ops: nth })).toMatchObject({ code: "invalid_args", details: { path: "patch_layers.expectedRev" } });
    expect((await call("patch_layers", { ops: nth, expectedRev: 3 })).found[0]).toMatchObject({ name: "Message", removed: true });
  });

  it("checks revisions of artboards that were only named", async () => {
    const { call, fail, host, screens } = await inbox();
    const ops = [{ op: "update_style", find: { name: "State" }, all: true, styles: { color: "#ff0000" } }];
    const all = (rev: number) => Object.fromEntries(screens.map((id) => [id, rev]));
    const before = host.getDoc();
    expect(await fail("patch_layers", { ops, expectedRev: 1 })).toMatchObject({ code: "invalid_args" });
    expect(await fail("patch_layers", { ops, expectedRev: { [screens[0]!]: 1 } })).toMatchObject({ code: "invalid_args", details: { missing: screens.slice(1), currentRev: { [screens[4]!]: 1 } } });
    expect(await fail("patch_layers", { ops, expectedRev: { ...all(1), [screens[5]!]: 9 } })).toMatchObject({ code: "conflict", details: { currentRev: { [screens[5]!]: 1 } } });
    expect(host.getDoc()).toBe(before);
    expect((await call("patch_layers", { ops, expectedRev: all(1) })).rev).toEqual(all(2));
  });

  it("asks for the revision of an artboard that a name in the batch deletes", async () => {
    const { host, call, fail, screens: [a, b] } = await inbox();
    await call("patch_layers", { ops: [{ op: "rename", nodeId: a, name: "Login" }, { op: "rename", nodeId: b, name: "Other login" }] });
    // The name leads to the second artboard only after the first has given it up, so nothing but the result shows that it is gone.
    const ops = [{ op: "rename", nodeId: a, name: "Login v2" }, { op: "rename", nodeId: b, name: "Old", as: "old" }, { op: "delete", nodeId: "@old" }].filter((op) => op.op !== "rename" || op.nodeId === a).map((op) => (op.op === "delete" ? { op: "delete", find: "Other login" } : op));
    const before = host.getDoc();
    expect(await fail("patch_layers", { ops, expectedRev: { [a!]: 2 } })).toMatchObject({ code: "invalid_args", details: { missing: [b] } });
    expect(host.getDoc()).toBe(before);
    expect((await call("patch_layers", { ops, expectedRev: { [a!]: 2, [b!]: 2 } })).found[0]).toMatchObject({ id: b, name: "Other login", removed: true });
  });

  it("answers a large copy in few words, and with all IDs if asked", async () => {
    const { call, host, screens: [id] } = await inbox();
    const copy = await call("patch_layers", { ops: [{ op: "duplicate", nodeId: id }] });
    expect(weight(copy)).toBeLessThan(600);
    expect(copy).toMatchObject({ changedTotal: 277 + 1 });
    for (const key of ["copiedIds", "changed"]) expect(copy).not.toHaveProperty(key);
    const { copiedIds, created } = await call("patch_layers", { ops: [{ op: "duplicate", nodeId: id, copiedIds: true }] });
    expect(copiedIds[id!]).toBe(created[0]);
    expect(Object.keys(copiedIds)).toHaveLength(278);
    for (const [old, now] of Object.entries(copiedIds) as [string, string][]) expect(host.getDoc().nodes[now]!.tag).toBe(host.getDoc().nodes[old]!.tag);
    const twice = await call("patch_layers", { ops: [1, 2].map((i) => ({ op: "duplicate", find: { name: "Composer bar", in: "Inbox" }, as: `c${i}`, name: `Copy ${i}` })).concat({ op: "delete", find: { name: "Send", in: "@c1" } } as never) });
    expect(twice.copiedIds.map((copy: { op: number }) => copy.op)).toEqual([0, 1]);
    for (const { ids } of twice.copiedIds) for (const now of Object.values(ids) as string[]) expect(host.getDoc().nodes[now]).toBeDefined();
    const title = (await call("find_layers", { query: "Row 1", frameId: id, limit: 1 })).layers[0].id;
    expect(Object.keys((await call("patch_layers", { ops: [{ op: "duplicate", nodeId: title }] })).copiedIds)).toContain(title);
  });

  it("uses parts again in Tailwind HTML of its own, but not in HTML that it imports", async () => {
    const { call, fail, host } = await inbox();
    const html = (name: string) => `<div class="flex gap-4"><use-layer name="${name}" in="Inbox"/><p class="text-sm">New</p></div>`;
    const insert = (name: string) => ({ ops: [{ op: "insert", parentId: "page-1", parseTailwind: true, node: { html: html(name) } }] });
    const { created, dropped } = await call("patch_layers", insert("Rail"));
    expect(dropped).toEqual([]);
    const inside = (id: string) => host.getDoc().nodes[id]!.children.map((child) => host.getDoc().nodes[child]!);
    expect(inside(created[0]).map((node) => [node.name, node.children.length])).toEqual([["Rail", 7], ["New", 0]]);
    const before = host.getDoc();
    expect(await fail("patch_layers", insert("Nothing"))).toMatchObject({ code: "not_found" });
    expect(host.getDoc()).toBe(before);
    const foreign = await call("import_html", { parentId: "page-1", html: html("Rail") });
    expect(foreign.dropped.join()).toContain("turned into a box");
    expect(inside(foreign.created[0])[0]!.children).toEqual([]);
  });
});

describe("pictures that cost less", () => {
  it("keeps the old call as it was, and sends the new wishes to the host", async () => {
    const { call, fail, asked, screens } = await inbox();
    const whole = await call("screenshot", { id: screens[0], scale: 2 });
    expect(whole).toMatchObject({ id: screens[0], scale: 2, mimeType: "image/png", ...PNG, key: expect.any(String) });
    const sheet = await call("screenshot", { id: "page-1", maxWidth: 1000 });
    await call("screenshot", { id: screens[1], region: { x: 0, y: 0, width: 64, height: 900 } });
    expect(asked).toEqual([[screens[0], 2], { ids: screens, scale: 1, maxWidth: 1000 }, { ids: [screens[1]], scale: 1, region: { x: 0, y: 0, width: 64, height: 900 } }]);

    expect(await call("screenshot", { id: screens[0], scale: 2, unless: whole.key })).toEqual({ id: screens[0], key: whole.key, unchanged: true });
    await call("patch_layers", { ops: [{ op: "update_text", find: { name: "Title", in: "Inbox, late" }, text: "Hello" }] });
    const again = await call("screenshot", { id: "page-1", maxWidth: 1000, unless: sheet.key });
    expect(again).toMatchObject({ ids: [screens[3]], unchangedIds: screens.filter((_, i) => i !== 3) });
    expect(asked).toHaveLength(4);
    // On a sheet it was too small to know what it looks like.
    expect(await call("screenshot", { id: screens[2], unless: sheet.key })).not.toHaveProperty("unchanged");
    expect(asked).toHaveLength(5);
    for (const args of [{}, { id: screens[0], ids: screens }, { ids: screens, region: { x: 0, y: 0, width: 9, height: 9 } }, { id: screens[0], scale: 4 }]) expect(await fail("screenshot", args)).toMatchObject({ code: "invalid_args" });
    expect(await fail("screenshot", { ids: ["gone"] })).toMatchObject({ code: "not_found" });
  });

  it("answers an unchanged picture over MCP as text, without an image", async () => {
    const { engine, call, screens: [id] } = await inbox();
    const { key } = await call("screenshot", { id });
    const result = await callForMcp(engine, "screenshot", { id, unless: key });
    expect(result.content.map((item) => item.type)).toEqual(["text"]);
    // Clients that show a model only structuredContent would leave the picture out.
    const drawn = await callForMcp(engine, "screenshot", { id });
    expect(drawn.content.map((item) => item.type)).toEqual(["image", "text"]);
    expect(drawn).not.toHaveProperty("structuredContent");
  });
});

describe("five everyday tasks (scripts/agent-cost)", () => {
  it.each(Object.keys(after))("%s: a third of the characters or less, and the same design", async (task) => {
    const run = async (flow: (typeof after)[string]) => {
      const { engine, host } = await inbox();
      const { tools, cost } = meter(engine);
      await flow(tools);
      const doc = host.getDoc();
      return { size: cost.sent + cost.received, largest: cost.largest.size, design: Object.values(doc.frames).map(({ id, x, y, width, height }) => [doc.nodes[id]!.name, x, y, width, height, exportInlineHtml(doc, id)]) };
    };
    const [before, now] = await Promise.all([run(best[task]!), run(after[task]!)]);
    expect(now.design).toEqual(before.design);
    expect(now.size).toBeLessThan(before.size * 0.34);
    expect(now.largest).toBeLessThanOrEqual(4000);
  });
});
