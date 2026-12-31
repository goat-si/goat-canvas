import { useState } from "react";
import { Section, Segments } from "../../components/controls.tsx";
import { exportPrototypeHtml } from "../../core/prototypeExport.ts";
import { copyCode, exportPng, exportSvg } from "../../interaction/clipboard.ts";
import { useApp } from "../../state/useEditor.ts";
import { saveFile } from "../codeFile.ts";

export function ExportSection({ id }: { id: string }) {
  const { editor } = useApp();
  const [scale, setScale] = useState<1 | 2 | 3>(2);
  const exportPrototype = () => {
    const { doc, pageId } = editor.state;
    try {
      const locale = document.documentElement.lang === "ko" ? "ko" : "en";
      saveFile(editor, { name: "prototype.html", type: "text/html", text: exportPrototypeHtml(doc, pageId, locale) });
    } catch (error) {
      editor.toast("Could not export prototype", { tone: "error", detail: error instanceof Error ? error.message : undefined });
    }
  };
  return (
    <Section title="Export" action={<button type="button" className="text-button" onClick={() => editor.openRight("code")}>Show code</button>}>
      <div className="button-grid is-stacked">
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "react")}>Copy React + Tailwind</button>
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "html")}>Copy HTML</button>
        <button type="button" className="button export-prototype" onClick={exportPrototype}
          title="Save all visible artboards and links on this page">Export Interactive Prototype (.html)</button>
      </div>
      <Segments label="PNG size" value={String(scale)} options={[{ value: "1", label: "1x" }, { value: "2", label: "2x" }, { value: "3", label: "3x" }]} onChange={(value) => setScale(value === "1" ? 1 : value === "3" ? 3 : 2)} />
      <div className="button-grid">
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "copy")}>Copy PNG</button>
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "download")}>Save PNG</button>
        <button type="button" className="button" onClick={() => void exportSvg(editor, id, "copy")}>Copy SVG</button>
        <button type="button" className="button" onClick={() => void exportSvg(editor, id, "download")}>Save SVG</button>
      </div>
    </Section>
  );
}
