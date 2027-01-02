import { describe, expect, it } from "vitest";
import { openFileHost } from "../../mcp-server/fileHost.ts";
import { parseCanvasFile } from "../../src/core/codegen.ts";
import type { PictureRequest } from "../../src/core/picture.ts";
import { createEngine, type McpHost } from "../../src/mcp/engine.ts";

async function demo() {
  const drawn: PictureRequest[] = [];
  const host: McpHost = { ...(await openFileHost(null, true)), picture: async (request) => { drawn.push(request); return { dataUrl: "data:image/png;base64,AAAA", width: 2, height: 2, scale: 1 }; } };
  const engine = createEngine(host);
  const call = async (name: string, args: unknown = {}) => (await engine.call(name, args)) as any;
  const fail = (name: string, args: unknown = {}) => engine.call(name, args).then(() => { throw new Error("It worked"); }, (error) => error);
  return { host, call, fail, drawn, node: (id: string) => host.getDoc().nodes[id]! };
}
const CHIP = '<span data-name="Chip" style="display:flex;color:#333333;gap:4px"><i data-name="Dot">o</i><b data-name="Word">New</b></span>';

describe("components", () => {
  it("lists masters with their instances, and gives an instance back to its master field by field", async () => {
    const { call, fail, node } = await demo();
    expect(await call("list_components")).toMatchObject({ total: 0, components: [] });
    const { created: [chip] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-pricing", as: "chip", node: { html: CHIP } }, { op: "create_component", nodeId: "@chip" }] });
    const { created: [copy] } = await call("patch_layers", { ops: [
      { op: "instantiate_component", find: "Chip", parentId: "demo-mobile", as: "c", styles: { color: "#ff0000", gap: 9 } },
      { op: "update", find: { name: "Word", in: "@c" }, text: "Mine", styles: { color: "#00ff00" } },
    ] });
    expect((await call("list_components")).components).toEqual([{ id: chip, name: "Chip", frameId: "demo-pricing", rev: 2, path: "Pricing card", layers: 3, instances: 1, texts: ["Dot", "Word"] }]);

    const word = node(copy).children[1]!;
    await call("reset_instance_overrides", { nodeId: word, fields: ["styles"] });
    expect(node(word)).toMatchObject({ text: "Mine", styles: {}, overrides: ["text"] });
    const reset = await call("reset_instance_overrides", { nodeId: copy, expectedRev: { "demo-mobile": 3 } });
    expect(reset.rev).toEqual({ "demo-mobile": 4 });
    expect(node(copy)).toMatchObject({ instanceOf: chip, styles: { color: "#333333", gap: "4px" } });
    expect(node(word)).toMatchObject({ text: "New" });
    for (const id of [copy, word]) expect(node(id).overrides).toBeUndefined();
    // From now on the instance follows its master again.
    await call("patch_layers", { ops: [{ op: "update_text", nodeId: node(chip).children[1], text: "Everywhere" }] });
    expect(node(word).text).toBe("Everywhere");
    expect(await fail("reset_instance_overrides", { nodeId: chip })).toMatchObject({ code: "invalid_target" });
    expect(await fail("patch_layers", { ops: [{ op: "reset_overrides", nodeId: copy }] })).toMatchObject({ code: "invalid_args" });
  });
});

describe("arrange_layers", () => {
  it("lines up artboards and free layers in one step, and explains why others stay", async () => {
    const { host, call, fail } = await demo();
    const nodeIds = ["demo-hero", "demo-pricing", "demo-mobile"];
    const places = () => nodeIds.map((id) => [host.getDoc().frames[id]!.x, host.getDoc().frames[id]!.y]);
    expect((await call("arrange_layers", { nodeIds, mode: "align-top" })).frames).toEqual(["demo-pricing"]);
    expect(places()).toEqual([[0, 0], [0, 0], [1360, 0]]);
    await call("arrange_layers", { nodeIds, mode: "tidy", gap: 40 });
    expect(places().map(([x]) => x)).toEqual([0, 1320, 2640]);
    const before = host.getDoc();
    expect(await call("arrange_layers", { nodeIds, mode: "distribute-h" })).toMatchObject({ applied: 0 });
    expect(await fail("arrange_layers", { nodeIds, mode: "distribute-h", expectedRev: 1 })).toMatchObject({ code: "invalid_args" });
    expect(host.getDoc()).toBe(before);

    const box = (name: string, left: number, top: number) => `<div data-name="${name}" style="position:absolute;left:${left}px;top:${top}px;width:40px;height:20px"></div>`;
    const { created: [stage] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "page-1", node: { html: `<div style="width:400px;height:300px">${box("a", 10, 10)}${box("b", 90, 30)}${box("c", 300, 50)}<p>In the flow</p></div>` } }] });
    const [a, b, c, text] = host.getDoc().nodes[stage]!.children as [string, string, string, string];
    await call("arrange_layers", { nodeIds: [a, b, c], mode: "distribute-h" });
    expect([a, b, c].map((id) => host.getDoc().nodes[id]!.styles.left)).toEqual(["10px", "155px", "300px"]);
    expect(await fail("arrange_layers", { nodeIds: [a, text], mode: "align-left" })).toMatchObject({ code: "invalid_target", details: { nodeIds: [text] } });
  });
});

describe("exports for a conversation", () => {
  it("gives small vector drawings, prototypes and documents, and refuses large ones with their size", async () => {
    const { call, fail } = await demo();
    const svg = await call("read_asset", { id: "demo-mobile", format: "svg" });
    expect(svg).toMatchObject({ mimeType: "image/svg+xml", chars: svg.content.length });
    expect(svg.content).toMatch(/^<svg [^]*<\/svg>\s*$/);
    expect((await call("read_asset", { id: "page-1", format: "prototype-html" })).content).toMatch(/^<!doctype html>/);
    await call("patch_layers", { ops: [{ op: "delete", nodeIds: ["demo-hero", "demo-pricing"] }] });
    const file = await call("read_asset", { format: "canvas-json" });
    expect(Object.keys(parseCanvasFile(file.content).doc!.frames)).toEqual(["demo-mobile"]);
    await call("patch_layers", { ops: [{ op: "insert", parentId: "demo-mobile", node: { tag: "p", text: "x".repeat(19_000) } }, { op: "insert", parentId: "demo-mobile", node: { tag: "p", text: "y".repeat(19_000) } }] });
    expect(await fail("read_asset", { format: "canvas-json" })).toMatchObject({ code: "asset_too_large", details: { maxChars: 30_000, chars: expect.any(Number) } });
    expect(await fail("read_asset", { format: "svg" })).toMatchObject({ code: "invalid_args" });
  });

  it("asks for a picture without a background only if that is wanted, and gives it another key", async () => {
    const { call, drawn } = await demo();
    const clear = await call("screenshot", { id: "demo-mobile", background: "transparent" });
    expect(drawn).toEqual([{ ids: ["demo-mobile"], scale: 1, transparent: true }]);
    expect((await call("screenshot", { id: "demo-mobile", maxWidth: 2000, background: "artboard" })).key).not.toBe(clear.key);
  });
});
