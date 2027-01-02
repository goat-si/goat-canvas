import { useT } from "../app/locale.ts";
import { useMedia } from "../components/useMedia.ts";
import { frameOf } from "../core/tree.ts";
import { type EditorState, SHEET } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { innermost } from "./changedLayers.ts";

export interface OutsideChange {
  /** Stands for this one change, so that a notice can tell it from the next. */
  readonly key: NonNullable<EditorState["outside"]>;
  readonly summary: string;
  show(): void;
  dismiss(): void;
}

/** What an agent or another window changed last, for the two places that can tell it: the layers panel, and the canvas without it. */
export function useOutsideChange(): OutsideChange | null {
  const { editor, view } = useApp();
  const t = useT();
  const outside = useEditor((state) => state.outside);
  const doc = useEditor((state) => state.doc);
  const changed = outside ? innermost(doc, outside.ids) : [];
  if (!outside || changed.length === 0) return null;
  const dismiss = () => editor.set({ outside: null });
  return {
    key: outside, dismiss,
    summary: t("{who} changed {layers}", {
      who: t(outside.source === "agent" ? "An agent" : "Another window"),
      layers: t(changed.length === 1 ? "{count} layer" : "{count} layers", { count: changed.length }),
    }),
    show() {
      // Changes on several pages are shown one page at a time, the first one now.
      const pageId = frameOf(doc, changed[0]!)?.pageId;
      if (pageId) editor.openPage(pageId);
      editor.select(changed.filter((id) => frameOf(doc, id)?.pageId === pageId).slice(0, 50));
      requestAnimationFrame(() => view.fitSelection());
      dismiss();
    },
  };
}

/** Whether the layers panel is there to tell it. A bottom sheet that is pulled down to its edge has no room for that. */
export function usePanelTells(): boolean {
  const isSheet = useMedia(`(max-width: ${SHEET}px)`);
  return useEditor((state) => state.leftOpen && !(isSheet && state.sheetStage === "peek"));
}
