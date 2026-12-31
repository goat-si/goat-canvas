import { useDeferredValue, useMemo, useState } from "react";
import { Section, Segments } from "../components/controls.tsx";
import { Icon } from "../components/icons.tsx";
import { copyCode, exportPng } from "../interaction/clipboard.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { codeOf, colorCode, fileOf, type Format, saveFile } from "./codeFile.ts";

/** The code of the selected layer or artboard. It follows every edit on the canvas. */
export function CodePanel() {
  const { editor, view } = useApp();
  const live = useEditor((state) => state.doc);
  const pageId = useEditor((state) => state.pageId);
  const selected = useEditor((state) => state.selection[0] ?? null);
  const [format, setFormat] = useState<Format>("react");
  const [wrap, setWrap] = useState(true);
  const doc = useDeferredValue(live);
  const frameIds = live.pages.find((page) => page.id === pageId)?.frameIds ?? [];
  const id = selected ?? (frameIds.length === 1 ? frameIds[0]! : null);
  const pieces = useMemo(() => (format === "theme" || id && doc.nodes[id] ? colorCode(codeOf(doc, id, format)) : []), [doc, id, format]);
  if (format === "theme") {
    return (
      <div className="code-panel">
        <div className="code-head">
          <h2>Design tokens</h2>
          <Segments label="Format" value={format} options={[{ value: "react", label: "React + Tailwind" }, { value: "html", label: "HTML" }, { value: "theme", label: "Tailwind @theme" }]} onChange={(value) => setFormat(value as Format)} />
          <div className="code-actions">
            <button type="button" className="button is-solid" onClick={() => void copyCode(editor, null, format)}><Icon name="copy" />Copy CSS</button>
            <button type="button" className="button" aria-label="Save theme.css" onClick={() => saveFile(editor, fileOf(editor.state.doc, null, format))}><Icon name="download" />.css</button>
          </div>
        </div>
        <pre className={`code${wrap ? " is-wrapped" : ""}`} tabIndex={0} aria-label="Tailwind theme CSS" data-testid="code">{pieces.map(([kind, text], i) => (kind ? <span key={i} className={`code-${kind}`}>{text}</span> : text))}</pre>
        <label className="check"><input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />Wrap long lines</label>
      </div>
    );
  }
  if (!id || !live.nodes[id]) {
    return (
      <Section title="Code">
        <Segments label="Format" value={format} options={[{ value: "react", label: "React + Tailwind" }, { value: "html", label: "HTML" }, { value: "theme", label: "Tailwind @theme" }]} onChange={(value) => setFormat(value as Format)} />
        <p>{frameIds.length > 0 ? "Pick what to turn into code, here or on the canvas." : "This page has no artboards yet."}</p>
        <div className="preset-list">
          {frameIds.map((frameId) => <button key={frameId} type="button" onClick={() => {
            editor.select([frameId]);
            view.reveal(frameId);
          }}><span>{live.nodes[frameId]?.name}</span><span>{live.frames[frameId]?.width} × {live.frames[frameId]?.height}</span></button>)}
        </div>
      </Section>
    );
  }
  const file = format === "react" ? ".tsx" : ".html";
  return (
    <div className="code-panel">
      <div className="code-head">
        <h2 title={live.nodes[id].name}>{live.nodes[id].name}</h2>
        <Segments label="Format" value={format} options={[{ value: "react", label: "React + Tailwind" }, { value: "html", label: "HTML" }, { value: "theme", label: "Tailwind @theme" }]} onChange={(value) => setFormat(value as Format)} />
        <div className="code-actions">
          <button type="button" className="button is-solid" onClick={() => void copyCode(editor, id, format)}><Icon name="copy" />Copy</button>
          <button type="button" className="button" aria-label={`Save ${file}`} onClick={() => saveFile(editor, fileOf(editor.state.doc, id, format))}><Icon name="download" />{file}</button>
          <button type="button" className="button" aria-label="Save .png" onClick={() => void exportPng(editor, id, 2, "download")}><Icon name="download" />.png</button>
        </div>
      </div>
      <pre className={`code${wrap ? " is-wrapped" : ""}`} tabIndex={0} aria-label={`${live.nodes[id].name} as ${format === "react" ? "React and Tailwind" : "HTML"}`} data-testid="code">
        {pieces.map(([kind, text], i) => (kind ? <span key={i} className={`code-${kind}`}>{text}</span> : text))}
      </pre>
      <label className="check"><input type="checkbox" checked={wrap} onChange={(event) => setWrap(event.target.checked)} />Wrap long lines</label>
    </div>
  );
}
