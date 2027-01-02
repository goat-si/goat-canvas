import { isImeKey, shortcutKey } from "./interaction/ime.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocale, useT } from "./app/locale.ts";
import { ARTBOARDS } from "./components/blocks.ts";
import { CanvasTools } from "./components/CanvasTools.tsx";
import { IconButton } from "./components/controls.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { CommentLayer } from "./components/CommentLayer.tsx";
import { ImportDialog } from "./components/ImportDialog.tsx";
import { addArtboard } from "./components/insert.ts";
import { AgentNotice, ConflictBar, Dialog, Toasts } from "./components/Notices.tsx";
import { PresentPreview } from "./components/Preview.tsx";
import { SelectionBar } from "./components/SelectionBar.tsx";
import { Shortcuts } from "./components/Shortcuts.tsx";
import { TemplateGallery } from "./components/TemplateGallery.tsx";
import { ToolRail } from "./components/ToolRail.tsx";
import { useToolRail } from "./components/railLayout.ts";
import { TopBar } from "./components/TopBar.tsx";
import { CanvasView } from "./interaction/canvasView.ts";
import { listenToKeyboard } from "./interaction/keyboard.ts";
import { LayersPanel } from "./panels/LayersPanel.tsx";
import { RightPanel } from "./panels/RightPanel.tsx";
import { type Editor, NARROW, type Phase, SHEET } from "./state/editor.ts";
import { AppProvider, useApp, useEditor } from "./state/useEditor.ts";
import "./styles/palette.css";
import "./styles/prototype.css";
import "./styles/locale.css";

export function App({ editor, onRetry }: { editor: Editor; onRetry: () => void }) {
  const locale = useLocale();
  useLayoutEffect(() => { document.documentElement.lang = locale; }, [locale]);
  useEffect(() => {
    const root = document.documentElement;
    const onPointer = () => { root.dataset.inputModality = "pointer"; };
    const onKey = (event: KeyboardEvent) => {
      if (isImeKey(event) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Tab" || event.key.startsWith("Arrow") || event.key === "Enter" || event.key === " ") {
        root.dataset.inputModality = "keyboard";
      }
    };
    addEventListener("pointerdown", onPointer, true);
    addEventListener("keydown", onKey, true);
    return () => {
      removeEventListener("pointerdown", onPointer, true);
      removeEventListener("keydown", onKey, true);
    };
  }, []);
  const phase = useSyncExternalStore(editor.subscribe, () => editor.state.phase);
  if (phase.name === "ready") return <Workspace editor={editor} />;
  return <Opening phase={phase} onRetry={onRetry} />;
}

function Opening({ phase, onRetry }: { phase: Phase; onRetry: () => void }) {
  const t = useT();
  return (
    <main className="opening" aria-busy={phase.name === "loading"}>
      {phase.name === "failed" ? (
        <div role="alert">
          <h1>{t("Your designs could not be read")}</h1>
          <p>{t("Nothing was changed or deleted. The storage answered: {detail}", { detail: phase.detail })}</p>
          <button type="button" className="button is-solid" onClick={onRetry}>{t("Try again")}</button>
        </div>
      ) : <p className="opening-wait">{t("Opening your canvas")}</p>}
    </main>
  );
}

/** Lets a field store what was typed. React tells a field that goes away nothing. */
function finishTyping(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.closest(".panel, .top-bar, .menu")) return false;
  active.blur();
  return true;
}

/** Keys that work everywhere in the app, also while a field has the focus. They run before the canvas sees them. */
function listenToAppKeys(view: CanvasView): () => void {
  const { editor } = view;
  const onKey = (event: KeyboardEvent) => {
    const { modal } = editor.state;
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || isImeKey(event) || editor.state.dialog) return;
    if (shortcutKey(event) === "k") {
      if (modal && modal !== "palette") return;
      view.text.finish();
      editor.set({ modal: modal === "palette" ? null : "palette" });
    } else if ((event.code === "Quote" || event.key === "'") && !modal) {
      editor.set({ dotGrid: !editor.state.dotGrid });
    } else if (event.code === "Backslash" && !modal) {
      if (finishTyping()) view.viewport.focus({ preventScroll: true });
      editor.togglePanels();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  addEventListener("keydown", onKey, true);
  return () => removeEventListener("keydown", onKey, true);
}

/** Follows the width of the window or the dock. */
function watchWidth(editor: Editor, workspace: HTMLElement | null): () => void {
  const narrow = matchMedia(`(max-width: ${NARROW - 1}px)`);
  const sheet = matchMedia(`(max-width: ${SHEET}px)`);
  const onNarrow = () => {
    finishTyping();
    editor.fitPanels(narrow.matches);
  };
  const onSheet = () => {
    workspace?.style.removeProperty("--sheet");
    if (workspace) delete workspace.dataset.sheetDragging;
  };
  narrow.addEventListener("change", onNarrow);
  sheet.addEventListener("change", onSheet);
  return () => {
    narrow.removeEventListener("change", onNarrow);
    sheet.removeEventListener("change", onSheet);
  };
}

function Workspace({ editor }: { editor: Editor }) {
  const t = useT();
  const sheetStage = useSyncExternalStore(editor.subscribe, () => editor.state.sheetStage);
  const rail = useToolRail();
  const workspace = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<CanvasView | null>(null);
  useEffect(() => {
    const next = new CanvasView(editor, viewport.current!, world.current!, overlay.current!);
    const stops = [listenToAppKeys(next), listenToKeyboard(next), watchWidth(editor, workspace.current)];
    setView(next);
    return () => {
      for (const stop of stops) stop();
      next.destroy();
      setView(null);
    };
  }, [editor]);
  const app = useMemo(() => (view ? { editor, view } : null), [editor, view]);
  return (
    <div ref={workspace} className="workspace" data-sheet-stage={sheetStage} data-layout={rail ? "rail" : undefined}>
      {app && <AppProvider value={app}>{rail ? <ToolRail /> : <TopBar />}<Panels /></AppProvider>}
      <main className="stage" data-canvas="">
        <div ref={viewport} className="viewport" tabIndex={0} role="application" aria-label={t("Canvas. Use the layer list to reach every layer by keyboard")} data-testid="viewport">
          <div ref={world} className="world" />
          <div ref={overlay} className="overlay" aria-hidden="true" />
        </div>
        {app && (
          <AppProvider value={app}>
            <CanvasState />
            <Minimap />
            <div className="stage-notices">
              <ConflictBar />
              <AgentNotice />
            </div>
            <CommentLayer />
            <SelectionBar />
            <CanvasTools />
            <Toasts />
            <Dialog />
          </AppProvider>
        )}
      </main>
      {app && <AppProvider value={app}><OpenModal /></AppProvider>}
    </div>
  );
}

function Minimap() {
  const { view } = useApp();
  const t = useT();
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const map = view.attachMinimap(host.current!, { width: 172, height: 108 });
    const resize = new ResizeObserver(() => map.update());
    resize.observe(view.viewport);
    return () => {
      resize.disconnect();
      map.destroy();
    };
  }, [view, open]);
  return (
    <div className="minimap">
      <div ref={host} />
      <IconButton icon="map" aria-expanded={open} label={t(open ? "Hide minimap" : "Show minimap")} onClick={() => setOpen(!open)} />
    </div>
  );
}

function OpenModal() {
  const modal = useEditor((state) => state.modal);
  if (modal === "templates") return <TemplateGallery />;
  if (modal === "present") return <PresentPreview />;
  if (modal === "shortcuts") return <Shortcuts />;
  return modal === "palette" ? <CommandPalette /> : modal === "import" ? <ImportDialog /> : null;
}

function Panels() {
  const { editor, view } = useApp();
  const leftOpen = useEditor((state) => state.leftOpen);
  const rightOpen = useEditor((state) => state.rightOpen);
  // In a dock the sheet takes half of the height, and what is being edited must not end up behind it.
  useEffect(() => {
    const [selected] = editor.state.selection;
    if (!selected || innerWidth > SHEET || (!leftOpen && !rightOpen)) return;
    const frame = requestAnimationFrame(() => view.reveal(selected));
    return () => cancelAnimationFrame(frame);
  }, [editor, view, leftOpen, rightOpen]);
  return (
    <>
      {leftOpen && <LayersPanel />}
      {rightOpen && <RightPanel />}
    </>
  );
}

/** The empty page, and the cursor of the chosen tool. */
function CanvasState() {
  const { editor, view } = useApp();
  const t = useT();
  const tool = useEditor((state) => state.tool);
  const empty = useEditor((state) => state.doc.pages.find((page) => page.id === state.pageId)?.frameIds.length === 0);
  return (
    <>
      <span hidden data-tool={tool} />
      {empty && tool !== "frame" && (
        <div className="empty-page">
          <h1>{t("This page is empty")}</h1>
          <p>{t("Start with an artboard. You can also draw one with F, or paste HTML.")}</p>
          <div>{ARTBOARDS.map((size) => <button key={size.name} type="button" className="button" title={`${size.width} × ${size.height}`} onClick={() => addArtboard(editor, view, size)}>{t(size.name)}</button>)}</div>
          <div>
            <button type="button" className="button" onClick={() => editor.set({ modal: "templates" })}>{t("Starter templates")}</button>
            <button type="button" className="button is-quiet" onClick={() => editor.set({ modal: "palette" })}>{t("Insert a block")}</button>
            <button type="button" className="button is-quiet" onClick={() => editor.set({ modal: "import" })}>{t("Import HTML")}</button>
          </div>
        </div>
      )}
    </>
  );
}
