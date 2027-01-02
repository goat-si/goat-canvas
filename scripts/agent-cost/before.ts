import { NEW_BELL, NEW_SCREEN, screenHtml } from "./fixture.ts";
import type { Flow, Tools } from "./meter.ts";

/**
 * The five tasks with the tools of 0.2.0, in two ways. `used` is what agents did in a day of real work: read the whole screen
 * to learn IDs, then look at the whole screen again. `best` is the cheapest way that 0.2.0 allowed, if the agent knew it.
 * A flow may only use IDs that an answer gave it.
 */

interface Layer { id: string; name: string; text?: string; children?: Layer[] }
const walk = (layer: Layer): Layer[] => [layer, ...(layer.children ?? []).flatMap(walk)];
const named = (layers: readonly Layer[], name: string, at = 0) => layers.filter((layer) => layer.name === name)[at]!.id;
const readAll = async (tools: Tools, id: string) => walk(((await tools.call("read_layers", { id })) as { layer: Layer }).layer);
const find = async (tools: Tools, args: Record<string, unknown>) => ((await tools.call("find_layers", args)) as { layers: (Layer & { frameId: string; path: string })[] }).layers;
const frames = async (tools: Tools) => ((await tools.call("list_frames", {})) as { frames: { id: string; name: string }[] }).frames;
const patch = async (tools: Tools, ops: readonly unknown[]) => (await tools.call("patch_layers", { ops })) as { created: string[] };

export const WORD = { old: "That was quick, thank you. One more thing: can the next orders use this address as well?", new: "That was fast, thank you. One more thing: can the next orders use this address as well?" };
export const COPY = { name: "Inbox, closed", left: 3040, top: 980, title: "Account closed", state: "Closed", color: "#8a2b2b" };
export const FIX = { title: "Who answers this week?", color: "#8a5a00" };

const copyOps = (frame: string, title: string, state: string, last: string) => [
  { op: "rename", nodeId: frame, name: COPY.name }, { op: "update_style", nodeId: frame, styles: { left: COPY.left, top: COPY.top } },
  { op: "update_text", nodeId: title, text: COPY.title }, { op: "update_text", nodeId: state, text: COPY.state },
  { op: "update_style", nodeId: state, styles: { color: COPY.color } }, { op: "delete", nodeId: last },
];
const swapOps = (icons: readonly string[], buttons: readonly string[]) => icons.flatMap((id, i) => [{ op: "delete", nodeId: id }, { op: "insert", parentId: buttons[i], node: { html: NEW_BELL } }]);

export const used: Readonly<Record<string, Flow>> = {
  async "change one word"(tools) {
    const frame = (await frames(tools)).find((item) => item.name === "Inbox, solved")!.id;
    const layer = (await readAll(tools, frame)).find((item) => item.text === WORD.old)!;
    await patch(tools, [{ op: "update_text", nodeId: layer.id, text: WORD.new }]);
    await tools.call("screenshot", { id: frame });
  },
  async "copy a screen, change three places"(tools) {
    const source = (await frames(tools)).find((item) => item.name === "Inbox")!.id;
    const copy = (await patch(tools, [{ op: "duplicate", nodeId: source }])).created[0]!;
    const layers = await readAll(tools, copy);
    await patch(tools, copyOps(copy, named(layers, "Title"), named(layers, "State"), named(layers, "Message", 3)));
    await tools.call("screenshot", { id: copy });
  },
  async "one icon on six screens"(tools) {
    for (const { id } of (await frames(tools)).slice(0, 6)) {
      const layers = await readAll(tools, id);
      await patch(tools, swapOps([named(layers, "Icon bell")], [named(layers, "Rail bell")]));
      await tools.call("screenshot", { id });
    }
  },
  async "build a new screen"(tools) {
    const page = ((await tools.call("list_frames", {})) as { pages: { id: string }[] }).pages[0]!.id;
    const id = (await patch(tools, [{ op: "insert", parentId: page, node: { html: screenHtml(NEW_SCREEN) } }])).created[0]!;
    await tools.call("screenshot", { id });
    const layers = await readAll(tools, id);
    await patch(tools, [{ op: "update_text", nodeId: named(layers, "Title"), text: FIX.title }, { op: "update_style", nodeId: named(layers, "State"), styles: { color: FIX.color } }]);
    await tools.call("screenshot", { id });
  },
  async "look over the page"(tools) {
    for (const { id } of await frames(tools)) {
      // Depth 2 of this screen costs about what depth 3 cost on the real one (9,020 characters).
      await tools.call("read_layers", { id, depth: 2 });
      await tools.call("screenshot", { id });
    }
  },
};

export const best: Readonly<Record<string, Flow>> = {
  async "change one word"(tools) {
    const exact = (await find(tools, { query: "That was quick" })).find(({ path }) => path.startsWith("Inbox, solved /"))!;
    await patch(tools, [{ op: "update_text", nodeId: exact.id, text: WORD.new }]);
    await tools.call("screenshot", { id: exact.id });
  },
  async "copy a screen, change three places"(tools) {
    const source = (await frames(tools)).find((item) => item.name === "Inbox")!.id;
    const copy = (await patch(tools, [{ op: "duplicate", nodeId: source }])).created[0]!;
    const title = await find(tools, { query: "Title", tag: "h1", frameId: copy });
    const state = await find(tools, { query: "State", frameId: copy });
    const messages = await find(tools, { query: "Message", frameId: copy });
    await patch(tools, copyOps(copy, title[0]!.id, state.find(({ name }) => name === "State")!.id, messages[3]!.id));
    await tools.call("screenshot", { id: copy });
  },
  async "one icon on six screens"(tools) {
    const icons = await find(tools, { query: "Icon bell" });
    const buttons = await find(tools, { query: "Rail bell" });
    await patch(tools, swapOps(icons.map(({ id }) => id), icons.map(({ frameId }) => buttons.find((item) => item.frameId === frameId)!.id)));
    for (const { frameId } of icons) await tools.call("screenshot", { id: buttons.find((item) => item.frameId === frameId)!.id });
  },
  async "build a new screen"(tools) {
    const page = ((await tools.call("list_frames", {})) as { pages: { id: string }[] }).pages[0]!.id;
    const id = (await patch(tools, [{ op: "insert", parentId: page, node: { html: screenHtml(NEW_SCREEN) } }])).created[0]!;
    await tools.call("screenshot", { id });
    const title = await find(tools, { query: "Title", tag: "h1", frameId: id });
    const state = await find(tools, { query: "State", frameId: id });
    await patch(tools, [{ op: "update_text", nodeId: title[0]!.id, text: FIX.title }, { op: "update_style", nodeId: state.find(({ name }) => name === "State")!.id, styles: { color: FIX.color } }]);
    await tools.call("screenshot", { id });
  },
  async "look over the page"(tools) {
    for (const { id } of await frames(tools)) {
      await tools.call("read_layers", { id, depth: 1 });
      await tools.call("screenshot", { id });
    }
  },
};
