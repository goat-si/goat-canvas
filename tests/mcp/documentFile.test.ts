import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeDoc, encodeDoc, openFileHost } from "../../mcp-server/fileHost.ts";
import { exportCanvasFile, parseCanvasFile } from "../../src/core/codegen.ts";
import { addComment } from "../../src/core/comments.ts";
import { createDemoDoc } from "../../src/core/seed.ts";
import { createEngine } from "../../src/mcp/engine.ts";

let folder = "";
let path = "";
describe("document files of the server", () => {
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "goat-canvas-file-"));
    path = join(folder, "design.goatcanvas.json");
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));
  const edit = async (text: string) => createEngine(await openFileHost(path, false)).call("patch_layers", { ops: [{ op: "update_text", find: "Choose Team", text }] });

  it("are the files that the app exports and imports, with tokens and comments, and nothing else is left in the folder", async () => {
    await writeFile(path, exportCanvasFile({ ...createDemoDoc(), tokens: { "color-ink": "#111111" } }));
    await edit("Pick it");
    await createEngine(await openFileHost(path, false)).call("comments", { action: "add", id: "demo-hero", body: "Nice" });
    const { doc, errors, dropped } = parseCanvasFile(await readFile(path, "utf8"));
    expect([errors, dropped]).toEqual([[], []]);
    expect(Object.values(doc!.nodes).some((node) => node.text === "Pick it")).toBe(true);
    expect([doc!.tokens, Object.values(doc!.comments).map((comment) => comment.messages[0]!.body)]).toEqual([{ "color-ink": "#111111" }, ["Nice"]]);
    expect(await readdir(folder)).toEqual(["design.goatcanvas.json"]);
  });

  it("start in this form, and keep the older one if they have it", async () => {
    await openFileHost(path, true);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ format: "goatcanvas", version: 1 });
    await writeFile(path, encodeDoc(createDemoDoc()));
    await edit("Pick it");
    const text = await readFile(path, "utf8");
    expect(JSON.parse(text)).toMatchObject({ v: 1, frames: [expect.any(String), expect.any(String), expect.any(String)] });
    expect(Object.values(decodeDoc(text).nodes).some((node) => node.text === "Pick it")).toBe(true);
  });

  it("are left alone if a part of them cannot be read", async () => {
    const whole = JSON.parse(exportCanvasFile(createDemoDoc()));
    const damaged = [{ ...whole, frames: [...whole.frames, { frame: 1 }] }, { ...whole, comments: [{ comment: null }] }, { ...whole, version: 9 }, { ...whole, index: null },
      { ...whole, frames: whole.frames.map((item: { nodes: object[] }, i: number) => (i === 0 ? { ...item, nodes: item.nodes.map((node, j) => (j === 3 ? { ...node, parentId: "gone" } : node)) } : item)) }];
    for (const file of damaged) {
      const text = JSON.stringify(file);
      await writeFile(path, text);
      await expect(openFileHost(path, false)).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(text);
    }
  });

  it("are left alone if a page, a token or an answer in a comment cannot be read, in either form", async () => {
    const doc = { ...createDemoDoc(), tokens: { "color-ink": "#111111" } };
    const { doc: told } = addComment(doc, { pageId: "page-1" }, "Someone", "Look", 1);
    const change = (file: any, what: string) => {
      const index = typeof file.index === "string" ? JSON.parse(file.index) : file.index;
      const comment = typeof file.comments[0] === "string" ? JSON.parse(file.comments[0]) : file.comments[0];
      if (what === "page") index.pages.push({ id: 5, name: "Lost" });
      if (what === "token") (file.tokens ?? index.tokens)["color-odd"] = { not: "a color" };
      if (what === "answer") comment.comment.messages.push({ id: "m2", text: "no body" });
      if (what === "away") comment.comment.pageId = "gone";
      const isText = typeof file.index === "string";
      return JSON.stringify({ ...file, index: isText ? JSON.stringify(index) : index, comments: [isText ? JSON.stringify(comment) : comment] });
    };
    for (const write of [exportCanvasFile, encodeDoc]) {
      const whole = write(told);
      for (const what of ["page", "token", "answer"]) {
        const text = change(JSON.parse(whole), what);
        await writeFile(path, text);
        await expect(openFileHost(path, false), `${write.name} ${what}`).rejects.toThrow(/damaged: a/);
        expect(await readFile(path, "utf8")).toBe(text);
      }
      // The app leaves out a comment whose page is gone, and opens the rest.
      for (const what of ["nothing", "away"]) {
        await writeFile(path, change(JSON.parse(whole), what));
        expect(Object.keys((await openFileHost(path, false)).getDoc().frames)).toHaveLength(3);
      }
    }
  });

  it("open with many answers to a comment, a mark at the start, no comments, and a number for a text", async () => {
    const { doc, comment } = addComment(createDemoDoc(), { pageId: "page-1" }, "Someone", "Look", 1);
    const answers = Array.from({ length: 700 }, (_, i) => ({ id: "m" + i, author: "Someone", body: "Answer " + i, at: i }));
    for (const write of [exportCanvasFile, encodeDoc]) {
      await writeFile(path, write({ ...doc, comments: { [comment.id]: { ...comment, messages: answers } } }));
      await edit("Pick it");
      expect(Object.values((await openFileHost(path, false)).getDoc().comments)[0]!.messages).toHaveLength(700);
    }
    const file = JSON.parse(exportCanvasFile(createDemoDoc()));
    file.comments = null;
    file.frames[0].nodes.find((node: { text?: unknown }) => node.text).text = 2024;
    await writeFile(path, "\ufeff" + JSON.stringify(file));
    await edit("Pick it");
    expect(Object.values(decodeDoc(await readFile(path, "utf8")).nodes).some((node) => node.text === "2024")).toBe(true);
    const twice = JSON.parse(exportCanvasFile(doc));
    twice.comments.push(twice.comments[0]);
    await writeFile(path, JSON.stringify(twice));
    await expect(openFileHost(path, false)).rejects.toThrow(/damaged: a comment/);
    const odd = JSON.parse(exportCanvasFile(createDemoDoc()));
    odd.frames[0].nodes.find((node: { text?: unknown }) => node.text).text = { words: "x" };
    await writeFile(path, JSON.stringify(odd));
    await expect(openFileHost(path, false)).rejects.toThrow(/its text is not readable/);
    for (const comments of ["none", { a: 1 }]) {
      await writeFile(path, JSON.stringify({ ...JSON.parse(exportCanvasFile(doc)), comments }));
      await expect(openFileHost(path, false)).rejects.toThrow(/damaged: the comments/);
    }
  });

  it("are never written in a way that could not be opened again", async () => {
    await writeFile(path, exportCanvasFile(createDemoDoc()));
    const engine = createEngine(await openFileHost(path, false));
    const deep = (levels: number) => `${"<div>".repeat(levels)}<p>x</p>${"</div>".repeat(levels)}`;
    let parentId = "demo-hero";
    const before: string[] = [];
    const grow = async () => {
      for (let i = 0; i < 40; i += 1) {
        before[0] = await readFile(path, "utf8");
        const { created } = (await engine.call("patch_layers", { ops: [{ op: "insert", parentId, node: { html: deep(20) } }] })) as { created: string[] };
        const { nodes } = decodeDoc(await readFile(path, "utf8"));
        for (parentId = created[0]!; nodes[parentId]!.tag === "div" && nodes[nodes[parentId]!.children[0]!]!.tag === "div"; ) parentId = nodes[parentId]!.children[0]!;
      }
    };
    await expect(grow()).rejects.toThrow(/was not saved.*nested more than 500 levels/);
    expect(await readFile(path, "utf8")).toBe(before[0]);
    expect(await readdir(folder)).toEqual(["design.goatcanvas.json"]);
    await edit("Pick it");
    expect(Object.values(decodeDoc(await readFile(path, "utf8")).nodes).some((node) => node.text === "Pick it")).toBe(true);
  });
});
