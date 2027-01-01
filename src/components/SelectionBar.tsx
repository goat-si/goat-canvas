import { copyCode } from "../interaction/clipboard.ts";
import { sendToChat } from "../interaction/chat.ts";
import { useT } from "../app/locale.ts";
import { deleteSelection, duplicateSelection } from "../interaction/keyboard.ts";
import { isLocked } from "../core/tree.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { mod, shiftMod } from "./keys.ts";

/** The actions for the selected layers. They stay in one place above the tools, so that they never cover the design. */
export function SelectionBar() {
  const { editor, view } = useApp();
  const t = useT();
  const shown = useEditor((state) => state.selection.length > 0 && !state.editingId);
  const single = useEditor((state) => (state.selection.length === 1 ? state.selection[0]! : null));
  const locked = useEditor((state) => state.selection.every((id) => isLocked(state.doc, id)));
  if (!shown) return null;
  const title = `${t(typeof window.goat?.composer?.attachChip === "function" ? "Adds the selection to your message" : "Copies a reference to paste into a chat")} (${shiftMod("↵")})`;
  return (
    <div className="selection-bar" role="toolbar" aria-label={t("Actions for the selection")} data-testid="selection-bar">
      <button type="button" className="button" aria-label={t("Add to chat")} title={title} onClick={() => void sendToChat(editor)}><Icon name="send" /><span>{t("Add to chat")}</span></button>
      {single && <IconButton icon="comment" label="Comment on this layer" tip="up" onClick={() => editor.set({ openComment: { kind: "draft", anchor: { pageId: editor.state.pageId, nodeId: single, u: 1, v: 0 } } })} />}
      {single && <IconButton icon="code" label="Copy React and Tailwind" tip="up" onClick={() => void copyCode(editor, single, "react")} />}
      <IconButton icon="copy" label="Duplicate" keys={mod("D")} tip="up" onClick={() => duplicateSelection(view)} />
      <IconButton icon="trash" className="selection-bar-delete" label={locked ? "Locked layers cannot be deleted" : "Delete"} keys="⌫" tip="up" disabled={locked} onClick={() => deleteSelection(view)} />
    </div>
  );
}
