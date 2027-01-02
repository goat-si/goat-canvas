import { describe, expect, it } from "vitest";
import { openFileHost } from "../../mcp-server/fileHost.ts";
import { parseCanvasFile } from "../../src/core/codegen.ts";
import { canMove } from "../../src/core/geometry.ts";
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

    // A field that changes nothing is a mistake, and names are taken in both spellings.
    await call("patch_layers", { ops: [{ op: "update", nodeId: word, styles: { "font-weight": 700 }, linkToArtboardId: "demo-hero" }] });
    for (const fields of [["color"], ["bogus"], ["text"]]) expect(await fail("reset_instance_overrides", { nodeId: copy, fields })).toMatchObject({ code: "invalid_op", details: { changed: ["linkToArtboardId", "styles.font-weight", "transition"] } });
    await call("reset_instance_overrides", { nodeId: copy, fields: ["styles.fontWeight"] });
    expect(node(word).overrides).toEqual(["linkToArtboardId", "transition"]);
    await call("reset_instance_overrides", { nodeId: copy, fields: ["linkToArtboardId"] });
    expect(node(word).overrides).toBeUndefined();
    expect(await call("reset_instance_overrides", { nodeId: copy })).toMatchObject({ changed: [], notes: [`"Chip" (${copy}) has no change of its own`] });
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

  it("says so if a layer stands where a transform puts it, instead of passing over it", async () => {
    const { host, call } = await demo();
    const { created: [stage] } = await call("patch_layers", { ops: [{ op: "insert", parentId: "page-1", node: { html: '<div style="width:400px;height:300px"><i style="position:absolute;top:50px;transform:translateX(40px)">x</i><i style="position:absolute;left:10px;top:0px;width:20px;height:20px">y</i></div>' } }] });
    const doc = host.getDoc();
    const [moved, plain] = doc.nodes[stage]!.children as [string, string];
    const measured = { [moved]: { x: 50, y: 50, width: 20, height: 20 }, [plain]: { x: 10, y: 0, width: 20, height: 20 } };
    expect([moved, plain].flatMap((id) => (["x", "y"] as const).map((axis) => canMove(doc, id, axis, { measured })))).toEqual([false, true, true, true]);
  });

  it("does not move layers by a guess where nothing is drawn", async () => {
    const { host, call, fail } = await demo();
    const layer = (id: string, styles: Record<string, unknown>, children: unknown[] = []) => ({ id, tag: "div", styles: { position: "absolute", ...styles }, children });
    await call("patch_layers", { ops: [{ op: "insert", parentId: "page-1", node: { id: "stage", tag: "div", styles: { width: 400, height: 300 }, children: [
      layer("px", { left: 10, top: 10, width: 40, height: 20 }), layer("half", { left: "50%", top: 10, width: 40, height: 20 }), layer("words", { left: 10, top: 90 }),
      layer("outer", { left: 200, top: 100, width: 100, height: 100 }, [layer("inner", { left: 5, top: 5, width: 10, height: 10 })]), layer("turned", { left: 0, top: 200, width: 50, height: 50, rotate: "20deg" }, [layer("t1", { left: 0, top: 0, width: 5, height: 5 }), layer("t2", { left: 20, top: 9, width: 5, height: 5 })]),
    ] } }] });
    const before = host.getDoc();
    for (const [nodeIds, lost] of [[["px", "half"], ["half"]], [["px", "words"], ["words"]], [["t1", "t2"], ["t1", "t2"]]]) for (const mode of ["align-left", "tidy"]) {
      expect(await fail("arrange_layers", { nodeIds, mode })).toMatchObject({ code: "invalid_target", details: { nodeIds: lost } });
    }
    expect(host.getDoc()).toBe(before);
    // What moves with its parent is not moved a second time.
    await call("arrange_layers", { nodeIds: ["px", "outer", "inner"], mode: "tidy", gap: 30 });
    expect(host.getDoc().nodes.inner!.styles).toMatchObject({ left: "5px", top: "5px" });
    await call("arrange_layers", { nodeIds: ["px"], mode: "align-right" });
    expect(host.getDoc().nodes.px!.styles.left).toBe("360px");
  });
});

describe("exports for a conversation", () => {
  it("gives small vector drawings, prototypes and documents, and refuses large ones with their size", async () => {
    const { call, fail } = await demo();
    const svg = await call("read_asset", { id: "demo-mobile", format: "svg" });
    expect(svg).toMatchObject({ mimeType: "image/svg+xml", chars: svg.content.length, estimated: true });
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
