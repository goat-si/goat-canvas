import { useEffect, useRef } from "react";
import { copyCode } from "../interaction/clipboard.ts";
import { sendToChat } from "../interaction/chat.ts";
import { deleteSelection, duplicateSelection } from "../interaction/keyboard.ts";
import { unionRects } from "../renderer/camera.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";
import { Icon } from "./icons.tsx";

const EDGE = 8;

/** The actions for the selected layers. It follows them on screen and stays inside the view. */
export function SelectionBar() {
  const { editor, view } = useApp();
  const shown = useEditor((state) => state.selection.length > 0 && !state.editingId && !state.openComment && state.tool === "select");
  const single = useEditor((state) => (state.selection.length === 1 ? state.selection[0]! : null));
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = bar.current;
    if (!shown || !element) return;
    return view.overlay.follow(element, () => {
      const rect = unionRects(editor.state.selection.map((id) => view.overlay.rectOf(id)).filter((item) => item !== null));
      const { clientWidth, clientHeight } = view.viewport;
      const visible = rect && !view.overlay.busy && rect.x < clientWidth && rect.y < clientHeight && rect.x + rect.width > 0 && rect.y + rect.height > 0;
      element.style.visibility = visible ? "visible" : "hidden";
      if (!rect || !visible) return;
      const { offsetWidth, offsetHeight } = element;
      const above = rect.y - offsetHeight - 28;
      const below = rect.y + rect.height + 34;
      const y = above >= EDGE ? above : below + offsetHeight <= clientHeight - 72 ? below : Math.max(EDGE, rect.y + 12);
      const x = Math.min(Math.max(EDGE, rect.x + rect.width / 2 - offsetWidth / 2), Math.max(EDGE, clientWidth - offsetWidth - EDGE));
      element.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    });
  }, [editor, shown, view]);
  if (!shown) return null;
  return (
    <div ref={bar} className="selection-bar" role="toolbar" aria-label="Actions for the selection" data-testid="selection-bar">
      <button type="button" className="button is-solid" title="Send to GOAT Chat (Cmd or Ctrl Enter)" onClick={() => void sendToChat(editor)}><Icon name="send" />Send to GOAT Chat</button>
      {single && <IconButton icon="comment" label="Comment on this layer" onClick={() => editor.set({ openComment: { kind: "draft", anchor: { pageId: editor.state.pageId, nodeId: single, u: 1, v: 0 } } })} />}
      {single && <IconButton icon="code" label="Copy React and Tailwind" onClick={() => void copyCode(editor, single, "react")} />}
      <IconButton icon="copy" label="Duplicate" keys="Cmd or Ctrl D" onClick={() => duplicateSelection(view)} />
      <IconButton icon="trash" label="Delete" keys="Backspace" onClick={() => deleteSelection(view)} />
    </div>
  );
}
