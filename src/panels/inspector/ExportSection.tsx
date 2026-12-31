import { useT } from "../../app/locale.ts";
import { useState } from "react";
import { Section, Segments } from "../../components/controls.tsx";
import { savePrototype } from "../../interaction/download.ts";
import { copyCode, exportPng, exportSvg } from "../../interaction/clipboard.ts";
import { useApp } from "../../state/useEditor.ts";

export function ExportSection({ id }: { id: string }) {
  const t = useT();
  const { editor, view } = useApp();
  const [scale, setScale] = useState<1 | 2 | 3>(2);
  return (
    <Section title="Export" action={<button type="button" className="text-button" onClick={() => editor.openRight("code")}>{t("Show code")}</button>}>
      <div className="button-grid is-stacked">
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "react")}>{t("Copy React + Tailwind")}</button>
        <button type="button" className="button" onClick={() => void copyCode(editor, id, "html")}>{t("Copy HTML")}</button>
        <button type="button" className="button export-prototype" onClick={() => savePrototype(view, editor.state.pageId)}
          title={t("Save all visible artboards and links on this page")}>{t("Export Interactive Prototype (.html)")}</button>
      </div>
      <Segments label="PNG size" value={String(scale)} options={[{ value: "1", label: "1x" }, { value: "2", label: "2x" }, { value: "3", label: "3x" }]} onChange={(value) => setScale(value === "1" ? 1 : value === "3" ? 3 : 2)} />
      <div className="button-grid">
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "copy")}>{t("Copy PNG")}</button>
        <button type="button" className="button" onClick={() => void exportPng(editor, id, scale, "download")}>{t("Save PNG")}</button>
        <button type="button" className="button" onClick={() => void exportSvg(editor, id, "copy")}>{t("Copy SVG")}</button>
        <button type="button" className="button" onClick={() => void exportSvg(editor, id, "download")}>{t("Save SVG")}</button>
      </div>
    </Section>
  );
}
