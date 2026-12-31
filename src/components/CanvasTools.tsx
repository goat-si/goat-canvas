import { useEffect } from "react";
import { useT } from "../app/locale.ts";
import type { Tool } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { ComponentMenu } from "./ComponentMenu.tsx";
import { IconButton } from "./controls.tsx";
import type { IconName } from "./icons.tsx";

const TOOLS: readonly (readonly [Tool, IconName, string, string])[] = [
  ["select", "select", "Select", "V"], ["hand", "hand", "Move around", "H"], ["frame", "frame", "Artboard", "F"],
  ["box", "box", "Box", "R"], ["text", "text", "Text", "T"], ["comment", "comment", "Comment", "C"],
];

export function CanvasTools() {
  const { editor, view } = useApp();
  const t = useT();
  const tool = useEditor((state) => state.tool);
  useEffect(() => {
    view.viewport.dataset.tool = tool;
  }, [tool, view]);
  return (
    <>
      <ComponentMenu />
      <div className="tools" role="toolbar" aria-label={t("Tools")}>
        {TOOLS.map(([id, icon, label, key]) => (
          <IconButton key={id} icon={icon} label={label} keys={key} tip="up" aria-pressed={tool === id} onClick={() => {
            editor.set({ tool: id });
            view.viewport.focus({ preventScroll: true });
          }} />
        ))}
      </div>
    </>
  );
}
