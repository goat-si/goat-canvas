import { useDeferredValue, useMemo, useState } from "react";
import { isLocked } from "../core/tree.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton, Segments } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { insertLayer, placeFor } from "./insert.ts";
import { Modal } from "./Modal.tsx";
import { readHtml } from "./readHtml.ts";

const WIDTHS = [1440, 1280, 768, 390].map((width) => ({ value: String(width), label: String(width) }));
/** Code that was not imported yet. Closing the dialog by accident must not throw it away. */
let unfinished = "";
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function ImportDialog() {
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const selected = useEditor((state) => state.selection[0] ?? null);
  const [source, setText] = useState(unfinished);
  const setSource = (text: string) => {
    unfinished = text;
    setText(text);
  };
  const [target, setTarget] = useState<"new" | "here">("new");
  const [width, setWidth] = useState("1280");
  const [failed, setFailed] = useState<string | null>(null);
  const read = useDeferredValue(source);
  const report = useMemo(() => readHtml(read), [read]);
  const place = selected && !isLocked(doc, selected) ? placeFor(doc, selected, false) : null;
  const close = () => editor.set({ modal: null });
  const cancel = () => {
    unfinished = "";
    close();
  };
  const load = async (file: File | undefined) => {
    if (!file) return;
    setFailed(null);
    try {
      if (file.size > 2_000_000) throw new Error("It is larger than 2 MB");
      setSource(await file.text());
    } catch (error) {
      setFailed(`${file.name} could not be read. ${error instanceof Error ? error.message : ""}`);
    }
  };
  const submit = () => {
    const now = readHtml(source);
    if (!now.html) return;
    const here = target === "here" && place !== null;
    if (insertLayer(editor, view, { node: { html: now.html }, name: "Imported HTML", wide: false, width: Number(width), alone: !here })) cancel();
  };
  return (
    <Modal label="Import HTML" className="import" onClose={close}>
      <header><h2>Import HTML</h2><IconButton icon="close" label="Close" onClick={close} /></header>
      <p>Paste markup or choose a file. Inline styles are kept. Scripts and outside images are removed.</p>
      <textarea data-autofocus="" className="import-code" rows={11} spellCheck={false} aria-label="HTML code" aria-describedby="import-report" placeholder={'<div style="padding: 24px">\n  <h1>Hello</h1>\n</div>'} value={source} onChange={(event) => setSource(event.target.value)} onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
      }} />
      <div className="import-row">
        <label className="button file-button"><Icon name="file" />Choose file<input type="file" accept=".html,.htm,.svg,text/html,image/svg+xml" onChange={(event) => {
          void load(event.target.files?.[0]);
          event.target.value = "";
        }} /></label>
        <p id="import-report" role="status" data-testid="import-report">
          {failed ?? (report.layers > 0 ? `${plural(report.layers, "layer")}${report.removed.length > 0 ? `, ${plural(report.removed.length, "item")} will be removed` : ""}` : report.note === null && source.trim() ? "Nothing in it can be drawn" : "")}
        </p>
      </div>
      {report.note && <p className="import-note">{report.note}</p>}
      {report.removed.length > 0 && <ul className="import-removed">{report.removed.slice(0, 4).map((line, i) => <li key={i}>{line}</li>)}{report.removed.length > 4 && <li>and {report.removed.length - 4} more</li>}</ul>}
      <div className="import-options">
        <Segments label="Put it" value={place ? target : "new"} options={[{ value: "new", label: "New artboard" }, ...(place ? [{ value: "here", label: `In "${doc.nodes[place.parentId]!.name}"` }] : [])]} onChange={(value) => setTarget(value as typeof target)} />
        {(target === "new" || !place) && <Segments label="Size" value={width} options={WIDTHS} onChange={setWidth} />}
      </div>
      <footer><button type="button" className="button" onClick={cancel}>Cancel</button><button type="button" className="button is-solid" disabled={!report.html} onClick={submit}>Import</button></footer>
    </Modal>
  );
}
