import { savePrototype } from "../interaction/download.ts";
import { useT } from "../app/locale.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { presentable, presentationOrder } from "../core/prototype.ts";
import { frameOf, subtreeIds } from "../core/tree.ts";
import type { ArtboardFrame, CanvasDoc, Transition } from "../core/types.ts";
import { isImeKey, shortcutKey } from "../interaction/ime.ts";
import { FrameRenderer } from "../renderer/frameRenderer.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { Segments } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";

interface Hotspot {
  id: string;
  destination: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SlideProps {
  doc: CanvasDoc;
  frame: ArtboardFrame;
  actualSize: boolean;
  navigate: (id: string, transition?: Transition) => void;
}

/** Check authored opacity inside the artboard. The slide itself may still be fading in. */
function visibleLink(element: Element) {
  if (!element.checkVisibility({ visibilityProperty: true })) return false;
  for (let at: Element | null = element; at; at = at.parentElement) {
    if (getComputedStyle(at).opacity === "0") return false;
  }
  return true;
}

/** The art and its hit areas share one transform. Resizing or sliding never moves them apart. */
function Slide({ doc, frame, actualSize, navigate }: SlideProps) {
  const t = useT();
  const art = useRef<HTMLDivElement>(null);
  const [hotspots, setHotspots] = useState<Hotspot[]>([]);
  useLayoutEffect(() => {
    const host = art.current!;
    const board = host.parentElement!;
    const stage = board.parentElement!;
    const renderer = new FrameRenderer(frame.id);
    host.replaceChildren(renderer.host);
    renderer.render(doc);
    const links = subtreeIds(doc.nodes, frame.id).filter((id) => {
      const target = doc.nodes[id]!.linkToArtboardId;
      return presentable(doc, target) && target !== frame.id;
    });
    const fit = () => {
      const scale = actualSize ? 1 : Math.min(1, (stage.clientWidth - 32) / frame.width, (stage.clientHeight - 32) / frame.height);
      if (scale <= 0) return;
      board.style.scale = String(scale);
      const area = board.getBoundingClientRect();
      const next: Hotspot[] = [];
      for (const id of links) {
        const element = renderer.elementOf(id);
        if (!element || !visibleLink(element)) continue;
        const rect = element.getBoundingClientRect();
        const x = Math.max(area.left, rect.left);
        const y = Math.max(area.top, rect.top);
        const width = Math.min(area.right, rect.right) - x;
        const height = Math.min(area.bottom, rect.bottom) - y;
        if (width <= 0 || height <= 0) continue;
        next.push({
          id, destination: doc.nodes[id]!.linkToArtboardId!, left: (x - area.left) / scale,
          top: (y - area.top) / scale, width: width / scale, height: height / scale,
        });
      }
      setHotspots(next);
    };
    const resize = new ResizeObserver(fit);
    resize.observe(stage);
    renderer.shadow.addEventListener("load", fit, true);
    for (const id of links) {
      const element = renderer.elementOf(id);
      if (element) resize.observe(element);
    }
    fit();
    return () => {
      resize.disconnect();
      renderer.shadow.removeEventListener("load", fit, true);
      renderer.host.remove();
    };
  }, [doc, frame, actualSize]);
  return (
    <div className="preview-frame-shell" style={{ width: frame.width, height: frame.height }}>
      <div ref={art} inert className="preview-art" />
      {hotspots.map(({ id, destination, ...rect }) => (
        <button key={id} type="button" className="preview-hotspot" data-link-hotspot="" data-testid={`preview-hotspot-${id}`}
          aria-label={t("Go to {name}", { name: doc.nodes[destination]!.name })} style={rect}
          onClick={() => navigate(destination, doc.nodes[id]?.transition)} />
      ))}
    </div>
  );
}

export function PresentPreview() {
  const t = useT();
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const pageId = useEditor((state) => state.pageId);
  const selection = useEditor((state) => state.selection);
  const selected = selection[0] && frameOf(doc, selection[0])?.id;
  const initial = presentable(doc, selected) ? selected : presentationOrder(doc, pageId)[0];
  const [current, setCurrent] = useState<{ id?: string; transition: Transition }>({ id: initial, transition: "instant" });
  const frame = doc.frames[presentable(doc, current.id) ? current.id : initial ?? ""];
  const frames = presentationOrder(doc, frame?.pageId ?? pageId);
  const at = frame ? frames.indexOf(frame.id) : -1;
  const [missed, setMissed] = useState(false);
  const [actualSize, setActualSize] = useState(false);
  const [hints, setHints] = useState(false);
  const toggleHints = () => {
    setMissed(false);
    setHints((shown) => !shown);
  };
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    stage.current?.scrollTo(0, 0);
  }, [frame?.id, actualSize]);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const pulse = () => {
    clearTimeout(timer.current);
    setMissed(true);
    timer.current = window.setTimeout(() => setMissed(false), 750);
  };
  const navigate = (id: string, transition: Transition = "instant") => {
    if (!presentable(doc, id) || id === frame?.id) return;
    if (stage.current?.contains(document.activeElement)) stage.current.focus({ preventScroll: true });
    setMissed(false);
    setCurrent({ id, transition });
  };
  const step = (delta: number) => {
    if (frames.length > 1) navigate(frames[(at + delta + frames.length) % frames.length]!);
  };
  const close = () => editor.set({ modal: null });
  return (
    <Modal label={t("Present preview")} className="present" onClose={close}>
      <div className="present-shell" onKeyDown={(event) => {
        if (isImeKey(event.nativeEvent) || event.ctrlKey || event.metaKey || event.altKey) return;
        if (frame && shortcutKey(event.nativeEvent) === "h") {
          event.preventDefault();
          if (!event.repeat) toggleHints();
          return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        step(event.key === "ArrowLeft" ? -1 : 1);
      }}>
        <header className="present-bar">
          <div className="present-title" aria-live="polite">
            <Icon name="play" /><span>{frame ? doc.nodes[frame.id]!.name : t("Present")}</span>
            {frame && <small>{frame.width} × {frame.height}</small>}
          </div>
          <div className="present-actions">
            {frame && <span className="present-counter">{at + 1} / {frames.length}</span>}
            <button type="button" className="icon-button" aria-label={t("Previous artboard")} title={`${t("Previous artboard")} (←)`} disabled={frames.length < 2} onClick={() => step(-1)}><Icon name="chevron" /></button>
            <button type="button" className="icon-button" aria-label={t("Next artboard")} title={`${t("Next artboard")} (→)`} disabled={frames.length < 2} onClick={() => step(1)}><Icon name="chevron" /></button>
            <button type="button" className="icon-button" aria-label={t("Close present preview")} data-autofocus="" onClick={close}><Icon name="close" /></button>
          </div>
        </header>
        <div ref={stage} tabIndex={-1} className={`present-stage${missed ? " is-missed" : ""}`} data-transition={current.transition}
          data-actual-size={actualSize} data-hints={hints}
          onPointerDown={(event) => {
            if (!hints && !(event.target instanceof Element && event.target.closest("[data-link-hotspot]"))) pulse();
          }}>
          {frame ? <Slide key={frame.id} frame={frame} actualSize={actualSize} doc={doc} navigate={navigate} /> : <p className="present-empty">{t("No visible artboards on this page")}</p>}
        </div>
        <footer className="present-foot">
          {frame && <>
            <Segments label="Zoom" value={actualSize ? "actual" : "fit"} onChange={(mode) => setActualSize(mode === "actual")}
              options={[{ value: "fit", label: "Fit" }, { value: "actual", label: "100%" }]} />
            <button type="button" className="button present-hints" aria-pressed={hints} aria-keyshortcuts="H" onClick={toggleHints}>
              <Icon name="link" />{t("Hotspot hints")}<kbd aria-hidden="true">H</kbd>
            </button>
            <button type="button" className="icon-button" aria-label={t("Export Interactive Prototype (.html)")}
              title={t("Export Interactive Prototype (.html)")} onClick={() => savePrototype(view, frame.pageId)}><Icon name="download" /></button>
          </>}
          <span><kbd>←</kbd><kbd>→</kbd> {t("Artboards")}</span><span><kbd>Esc</kbd> {t("Exit")}</span>
        </footer>
      </div>
    </Modal>
  );
}
