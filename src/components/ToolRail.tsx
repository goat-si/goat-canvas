import { useT } from "../app/locale.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { ToolButtons } from "./CanvasTools.tsx";
import { IconButton } from "./controls.tsx";
import { mod } from "./keys.ts";
import { CanvasMenu, HistoryButtons, PanelToggle, SaveStatus, ZoomControl } from "./TopBar.tsx";

/** Everything of the top bar and the floating tools in one column. The document name stands over the pages, in the left panel. */
export function ToolRail() {
  const { editor } = useApp();
  const t = useT();
  const leftOpen = useEditor((state) => state.leftOpen);
  return (
    <header className="tool-rail">
      <PanelToggle side="left" tip="right" />
      <div role="toolbar" aria-orientation="vertical" aria-label={t("Tools")}>
        <ToolButtons tip="right" />
      </div>
      <IconButton icon="plus" label="Insert or run a command" keys={mod("K")} tip="right" aria-haspopup="dialog" data-testid="open-palette" onClick={() => editor.set({ modal: "palette" })} />
      <div className="rail-end">
        {!leftOpen && <SaveStatus />}
        <HistoryButtons tip="right" />
        <ZoomControl rail />
        <IconButton icon="play" label="Present" keys={mod("↵")} tip="right" aria-haspopup="dialog" onClick={() => editor.set({ modal: "present" })} />
        <CanvasMenu rail />
        <PanelToggle side="right" tip="right" />
      </div>
    </header>
  );
}
