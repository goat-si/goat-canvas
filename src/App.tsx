import { useEffect, useMemo, useRef, useState } from "react";
import { CanvasTools } from "./components/CanvasTools.tsx";
import { CommentLayer } from "./components/CommentLayer.tsx";
import { ConflictBar, Dialog, Toasts } from "./components/Notices.tsx";
import { SelectionBar } from "./components/SelectionBar.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { CanvasView } from "./interaction/canvasView.ts";
import { listenToKeyboard } from "./interaction/keyboard.ts";
import { addPreset, PRESETS } from "./interaction/presets.ts";
import { LayersPanel } from "./panels/LayersPanel.tsx";
import { RightPanel } from "./panels/RightPanel.tsx";
import type { Editor, Phase } from "./state/editor.ts";
import { AppProvider, useApp, useEditor } from "./state/useEditor.ts";
import { useSyncExternalStore } from "react";

export function App({ editor, onRetry }: { editor: Editor; onRetry: () => void }) {
  const phase = useSyncExternalStore(editor.subscribe, () => editor.state.phase);
  if (phase.name === "ready") return <Workspace editor={editor} />;
  return <Opening phase={phase} onRetry={onRetry} />;
}

function Opening({ phase, onRetry }: { phase: Phase; onRetry: () => void }) {
  return (
    <main className="opening" aria-busy={phase.name === "loading"}>
      {phase.name === "failed" ? (
        <div role="alert">
          <h1>Your designs could not be read</h1>
          <p>Nothing was changed or deleted. The storage answered: {phase.detail}</p>
          <button type="button" className="button is-solid" onClick={onRetry}>Try again</button>
        </div>
      ) : <p className="opening-wait">Opening your canvas</p>}
    </main>
  );
}

function Workspace({ editor }: { editor: Editor }) {
  const viewport = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<CanvasView | null>(null);
  useEffect(() => {
    const next = new CanvasView(editor, viewport.current!, world.current!, overlay.current!);
    const stopKeys = listenToKeyboard(next);
    setView(next);
    return () => {
      stopKeys();
      next.destroy();
      setView(null);
    };
  }, [editor]);
  const app = useMemo(() => (view ? { editor, view } : null), [editor, view]);
  return (
    <div className="workspace">
      {app && <AppProvider value={app}><TopBar /><Panels /></AppProvider>}
      <main className="stage" data-canvas="">
        <div ref={viewport} className="viewport" tabIndex={0} role="application" aria-label="Canvas. Use the layer list to reach every layer by keyboard" data-testid="viewport">
          <div ref={world} className="world" />
          <div ref={overlay} className="overlay" aria-hidden="true" />
        </div>
        {app && (
          <AppProvider value={app}>
            <CanvasState />
            <ConflictBar />
            <CommentLayer />
            <SelectionBar />
            <CanvasTools />
            <Toasts />
            <Dialog />
          </AppProvider>
        )}
      </main>
    </div>
  );
}

function Panels() {
  const leftOpen = useEditor((state) => state.leftOpen);
  const rightOpen = useEditor((state) => state.rightOpen);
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
  const tool = useEditor((state) => state.tool);
  const empty = useEditor((state) => state.doc.pages.find((page) => page.id === state.pageId)?.frameIds.length === 0);
  return (
    <>
      <span hidden data-tool={tool} />
      {empty && tool !== "frame" && (
        <div className="empty-page">
          <h1>This page is empty</h1>
          <p>Start with an artboard. You can also draw one with F, or paste HTML.</p>
          <div>{PRESETS.map((preset) => <button key={preset.name} type="button" className="button" onClick={() => addPreset(editor, view, preset)}>{preset.name}</button>)}</div>
        </div>
      )}
    </>
  );
}
