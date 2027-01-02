import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeDoc, encodeDoc, openFileHost } from "../../mcp-server/fileHost.ts";
import { exportCanvasFile, parseCanvasFile } from "../../src/core/codegen.ts";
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
});
