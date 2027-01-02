import { isImeKey } from "../interaction/ime.ts";
import { useDeferredValue, useMemo, useState } from "react";
import { useT } from "../app/locale.ts";
import { importHtml, type ImportOptions } from "../core/importHtml.ts";
import { guessJsx, JsxError, jsxToHtml } from "../core/jsx.ts";
import type { LayerNodeInput, LayerTreeInput } from "../core/types.ts";
import { frameOf, isLocked } from "../core/tree.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton, Segments } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { insertLayer, placeFor } from "./insert.ts";
import { Modal } from "./Modal.tsx";

const WIDTHS = [1440, 1280, 768, 390].map((width) => ({ value: String(width), label: String(width) }));
/** Code that was not imported yet. Closing the dialog by accident must not throw it away. */
let unfinished = "";

function layerCount(node: LayerNodeInput): number {
  return "html" in node || "use" in node ? 0 : 1 + (node.children ?? []).reduce((total, child) => total + layerCount(child), 0);
}

interface ImportReport {
  readonly root: LayerTreeInput | null;
  readonly layers: number;
  readonly dropped: readonly string[];
  /** Why nothing can be imported, with the values that the words have room for. */
  readonly note: string | null;
  readonly values?: Readonly<Record<string, string | number>>;
}

const PROBLEMS = {
  value: "Line {line}: only the running program knows {part}. Write the value itself, or paste the rendered HTML.",
  component: "Line {line}: {part} is a component of the program. Paste the HTML that it renders.",
  several: "Line {line}: here begins a second piece of JSX. Paste only the one you want.",
  code: "Line {line}: this JSX cannot be read.",
} as const;

export function previewImport(source: string, options: ImportOptions = {}): ImportReport {
  const nothing = { root: null, layers: 0, dropped: [] };
  let html = source;
  const guess = guessJsx(source);
  if (guess !== "none") {
    try {
      html = jsxToHtml(source);
    } catch (error) {
      if (!(error instanceof JsxError)) throw error;
      // Some HTML has a word of JSX in it and is none. Then it is read as what it is.
      if (guess === "certain" || error.kind !== "code") return { ...nothing, note: PROBLEMS[error.kind], values: { line: error.line, part: error.part } };
    }
  }
  if (!/<[a-z]/i.test(html)) return { ...nothing, note: source.trim() ? "Paste HTML with at least one element." : null };
  const { root, dropped } = importHtml(html, options);
  return { root, layers: root ? layerCount(root) : 0, dropped, note: null };
}

export function ImportDialog() {
  const { editor, view } = useApp();
  const t = useT();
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
  const place = selected && !isLocked(doc, selected) ? placeFor(doc, selected, false) : null;
  const here = target === "here" && place !== null;
  const targetWidth = here ? frameOf(doc, place.parentId)?.width : Number(width);
  const report = useMemo(() => previewImport(read, { width: targetWidth, tokens: doc.tokens }), [read, targetWidth, doc.tokens]);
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
    if (read !== source || !report.root) return;
    if (insertLayer(editor, view, { node: report.root, name: "Imported HTML", wide: false, width: Number(width), alone: !here })) cancel();
  };
  return (
    <Modal label={t("Import HTML")} className="import" onClose={close}>
      <header><h2>{t("Import HTML")}</h2><IconButton icon="close" label={t("Close")} onClick={close} /></header>
      <p>{t("Paste HTML or JSX, or choose a file. Inline CSS and supported Tailwind utilities become editable layers. Scripts, style sheets and external images are removed.")}</p>
      <textarea data-autofocus="" className="import-code" rows={11} spellCheck={false} aria-label={t("HTML code")} aria-describedby="import-report import-note" placeholder={'<div class="p-6 rounded-xl">\n  <h1>Hello</h1>\n</div>'} value={source} onChange={(event) => setSource(event.target.value)} onKeyDown={(event) => {
        if (isImeKey(event.nativeEvent) || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
        event.preventDefault();
        submit();
      }} />
      <div className="import-row">
        <label className="button file-button"><Icon name="file" />{t("Choose file")}<input type="file" accept=".html,.htm,.svg,.jsx,.tsx,text/html,image/svg+xml" onChange={(event) => {
          void load(event.target.files?.[0]);
          event.target.value = "";
        }} /></label>
        <p id="import-report" role="status" data-testid="import-report">
          {failed ?? (report.layers > 0 ? `${t(report.layers === 1 ? "{count} layer" : "{count} layers", { count: report.layers })}${report.dropped.length > 0 ? `, ${t(report.dropped.length === 1 ? "{count} item will be removed" : "{count} items will be removed", { count: report.dropped.length })}` : ""}` : report.note === null && source.trim() ? t("Nothing in it can be drawn") : "")}
        </p>
      </div>
      <div id="import-note" role="status">{report.note && <p className="import-note">{t(report.note, report.values)}</p>}</div>
      {report.dropped.length > 0 && <ul className="import-removed">{report.dropped.slice(0, 4).map((line, i) => <li key={i}>{line}</li>)}{report.dropped.length > 4 && <li>{t("and {count} more", { count: report.dropped.length - 4 })}</li>}</ul>}
      <div className="import-options">
        <Segments label="Put it" value={place ? target : "new"} options={[{ value: "new", label: "New artboard" }, ...(place ? [{ value: "here", label: t('In "{name}"', { name: doc.nodes[place.parentId]!.name }) }] : [])]} onChange={(value) => setTarget(value as typeof target)} />
        {(target === "new" || !place) && <Segments label="Size" value={width} options={WIDTHS} onChange={setWidth} />}
      </div>
      <footer><button type="button" className="button" onClick={cancel}>{t("Cancel")}</button><button type="button" className="button is-solid" disabled={read !== source || !report.root} onClick={submit}>{t("Import")}</button></footer>
    </Modal>
  );
}
