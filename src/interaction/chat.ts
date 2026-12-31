import { ancestorsOf, frameOf, textOf, topMost } from "../core/tree.ts";
import type { CanvasDoc } from "../core/types.ts";
import type { Editor } from "../state/editor.ts";
import { copyWithNotice } from "./clipboard.ts";

export const APP_ID = "goat-canvas";

/** What an agent needs to find a layer again: its IDs, its place and the rev for `patch_layers`. */
export function chipFor(doc: CanvasDoc, id: string): GoatComposerChip {
  const node = doc.nodes[id]!;
  const frame = frameOf(doc, id)!;
  const isFrame = frame.id === id;
  const text = textOf(doc, id).slice(0, 200);
  const path = ancestorsOf(doc, id).map((item) => item.name).reverse();
  return {
    appId: APP_ID, kind: isFrame ? "frame" : "layer", id, label: node.name,
    summary: isFrame ? `Artboard, ${frame.width} × ${frame.height}` : `<${node.tag}> in ${path.join(" / ")}${text ? `: "${text}"` : ""}`,
    meta: { frameId: frame.id, frameName: doc.nodes[frame.id]!.name, pageId: frame.pageId, rev: frame.rev, tag: node.tag, path, ...(text ? { text } : {}) },
  };
}

const asMarkdown = (chip: GoatComposerChip) =>
  `**${chip.label}** (${chip.kind} \`${chip.id}\`)\n${chip.summary ?? ""}\n\n\`\`\`json\n${JSON.stringify(chip, null, 2)}\n\`\`\``;

export async function sendToChat(editor: Editor, ids: readonly string[] = editor.state.selection): Promise<void> {
  const { doc } = editor.state;
  const chips = topMost(doc, ids).map((id) => chipFor(doc, id));
  if (chips.length === 0) return;
  const name = chips.length === 1 ? `"${chips[0]!.label}"` : `${chips.length} layers`;
  const composer = window.goat?.composer;
  if (typeof composer?.attachChip === "function") {
    try {
      for (const chip of chips) await composer.attachChip(chip);
      editor.toast(`${name} added to your message`);
    } catch (error) {
      editor.toast("GOAT did not take the layer", { detail: error instanceof Error ? error.message : undefined, tone: "error" });
    }
    return;
  }
  await copyWithNotice(editor, chips.map(asMarkdown).join("\n\n"), `${name} copied for chat`, "Layer reference", "Paste it into any chat. Inside GOAT it goes straight to your message.");
}
