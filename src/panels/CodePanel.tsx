import { useDeferredValue, useMemo, useState } from "react";
import { useT } from "../app/locale.ts";
import { Icon } from "../components/icons.tsx";
import { copyCode, exportPng } from "../interaction/clipboard.ts";
import { saveFile } from "../interaction/download.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { codeOf, colorCode, fileOf, type Format } from "./codeFile.ts";

const FORMATS = [["react", "React + Tailwind"], ["html", "HTML"], ["theme", "@theme"]] as const;

/** Layer exports follow the selection. The theme belongs to the entire document. */
export function CodePanel() {
  const { editor, view } = useApp();
  const t = useT();
  const live = useEditor((state) => state.doc);
  const pageId = useEditor((state) => state.pageId);
  const selected = useEditor((state) => state.selection[0] ?? null);
  const [format, setFormat] = useState<Format>("react");
  const [wrap, setWrap] = useState(true);
  const doc = useDeferredValue(live);
  const frameIds = live.pages.find((page) => page.id === pageId)?.frameIds ?? [];
  const id = selected ?? (frameIds.length === 1 ? frameIds[0]! : null);
  const theme = format === "theme";
  const pieces = useMemo(() => theme || (id && doc.nodes[id]) ? colorCode(codeOf(doc, id, format)) : [], [theme, doc, id, format]);
  const name = theme ? t("Design tokens") : id && live.nodes[id]?.name;
  const file = theme ? ".css" : format === "react" ? ".tsx" : ".html";
  return (
    <div className="code-panel">
      <div className="code-head">
        <h2 title={name ?? undefined}>{name ?? t("Code")}</h2>
        <div className="segments" role="group" aria-label={t("Format")}>
          {FORMATS.map(([key, label]) => <button key={key} type="button" aria-label={key === "theme" ? "Tailwind @theme" : label}
            aria-pressed={format === key} onClick={() => setFormat(key)}>{label}</button>)}
        </div>
        {name != null && <div className="code-actions">
          <button type="button" className="button is-solid" onClick={() => void copyCode(editor, id, format)}>
            <Icon name="copy" />{t(theme ? "Copy CSS" : "Copy")}
          </button>
          <button type="button" className="button" aria-label={t("Save {file}", { file: theme ? "theme.css" : file })}
            onClick={() => saveFile(editor, fileOf(editor.state.doc, id, format))}><Icon name="download" />{file}</button>
          {!theme && id && <button type="button" className="button" aria-label={t("Save {file}", { file: ".png" })}
            onClick={() => void exportPng(editor, id, 2, "download")}><Icon name="download" />.png</button>}
        </div>}
      </div>
      {name == null ? <div className="section">
        <p>{t(frameIds.length ? "Pick what to turn into code, here or on the canvas." : "This page has no artboards yet.")}</p>
        <div className="preset-list">
          {frameIds.map((frameId) => <button key={frameId} type="button" onClick={() => {
            editor.select([frameId]);
            view.reveal(frameId);
          }}><span>{live.nodes[frameId]?.name}</span><span>{live.frames[frameId]?.width} × {live.frames[frameId]?.height}</span></button>)}
        </div>
      </div> : <>
        <pre className={`code${wrap ? " is-wrapped" : ""}`} tabIndex={0} data-testid="code"
          aria-label={theme ? t("Tailwind theme CSS") : t("{name} as {format}", { name, format: format === "react" ? "React and Tailwind" : "HTML" })}>
          {pieces.map(([kind, text], i) => kind ? <span key={i} className={`code-${kind}`}>{text}</span> : text)}
        </pre>
        <label className="check"><input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />{t("Wrap long lines")}</label>
      </>}
    </div>
  );
}
