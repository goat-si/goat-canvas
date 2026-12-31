import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { applyTheme, readTheme, type Theme, writePreference } from "../app/preferences.ts";
import type { WheelMode } from "../renderer/camera.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";
import { Icon } from "./icons.tsx";

const NEXT_THEME: Record<Theme, Theme> = { light: "dark", dark: "system", system: "light" };
const THEME_ICON = { light: "sun", dark: "moon", system: "system" } as const;

function ThemeButton() {
  const [theme, setTheme] = useState(readTheme);
  const next = NEXT_THEME[theme];
  return (
    <IconButton icon={THEME_ICON[theme]} label={`Theme: ${theme}. Switch to ${next}`} data-testid="theme" onClick={() => {
      applyTheme(next);
      setTheme(next);
    }} />
  );
}

function SaveStatus() {
  const status = useEditor((state) => state.status);
  const storage = useEditor((state) => state.storage);
  let text = { saved: "Saved", saving: "Saving", unsaved: "Unsaved changes", error: status.detail ?? "Not saved" }[status.state];
  let title = storage?.kind === "goat" ? "Stored in GOAT" : "Stored in this browser";
  if (storage?.kind === "memory") {
    text = "Not saved";
    title = "This window has no storage. Your work is lost when you close it";
  } else if (storage && !storage.optimistic) title = "Stored in GOAT. This version of GOAT keeps only the last change if two windows edit the same artboard";
  const bad = status.state === "error" || storage?.kind === "memory";
  return <span className={`save-status${bad ? " is-bad" : ""}`} role="status" title={status.detail ?? title} data-testid="save-status" data-storage={storage?.kind}>{text}</span>;
}

const WHEEL: readonly (readonly [WheelMode, string])[] = [["auto", "Detect mouse or trackpad"], ["zoom", "Always zoom"], ["pan", "Always scroll"]];

function ZoomControl() {
  const { editor, view } = useApp();
  const wheelMode = useEditor((state) => state.wheelMode);
  const [open, setOpen] = useState(false);
  const label = useRef<HTMLSpanElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  // The number follows the camera without a render, so that zooming stays free of React work.
  useEffect(() => {
    const show = () => {
      if (label.current) label.current.textContent = `${Math.round(view.camera.camera.z * 100)}%`;
    };
    show();
    return view.camera.onChange(show);
  }, [view]);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>(".menu button")?.focus();
    const onPress = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    addEventListener("pointerdown", onPress, true);
    return () => removeEventListener("pointerdown", onPress, true);
  }, [open]);
  const run = (action: () => void) => () => {
    action();
    close();
  };
  const onMenuKey = (event: KeyboardEvent) => {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: (at + 1) % items.length, ArrowUp: (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
    if (next !== undefined) items[next]!.focus();
    else if (event.key === "Escape" || event.key === "Tab") close();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div className="zoom" ref={root}>
      <IconButton icon="minus" label="Zoom out" className="wide-only" onClick={() => view.zoomBy(0.8)} />
      <button ref={trigger} type="button" className="zoom-value" aria-haspopup="menu" aria-expanded={open} aria-label="Zoom options" onClick={() => setOpen(!open)}><span ref={label} data-testid="zoom" /></button>
      <IconButton icon="plus" label="Zoom in" className="wide-only" onClick={() => view.zoomBy(1.25)} />
      {open && (
        <div className="menu" role="menu" aria-label="Zoom" onKeyDown={onMenuKey}>
          <button type="button" role="menuitem" onClick={run(() => view.fitPage(true))}>Fit all artboards<kbd>Shift 1</kbd></button>
          <button type="button" role="menuitem" onClick={run(() => view.fitSelection())}>Fit selection<kbd>Shift 2</kbd></button>
          {[0.5, 1, 2].map((zoom) => <button key={zoom} type="button" role="menuitem" onClick={run(() => view.zoomTo(zoom))}>{zoom * 100}%</button>)}
          <hr />
          <p id="wheel-label">Mouse wheel</p>
          {WHEEL.map(([mode, name]) => (
            <button key={mode} type="button" role="menuitemradio" aria-checked={wheelMode === mode} onClick={run(() => {
              editor.set({ wheelMode: mode });
              writePreference("wheel", mode);
            })}>{name}{wheelMode === mode && <Icon name="check" />}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function TopBar() {
  const { editor } = useApp();
  const leftOpen = useEditor((state) => state.leftOpen);
  const rightOpen = useEditor((state) => state.rightOpen);
  const canUndo = useEditor((state) => state.history.past.length > 0);
  const canRedo = useEditor((state) => state.history.future.length > 0);
  const name = useEditor((state) => state.doc.name);
  const narrow = () => innerWidth < 860;
  return (
    <header className="top-bar">
      <div className="top-start">
        <IconButton icon="layers" label={leftOpen ? "Hide layers" : "Show layers"} aria-pressed={leftOpen} onClick={() => editor.set({ leftOpen: !leftOpen, ...(narrow() ? { rightOpen: false } : {}) })} />
        <span className="doc-name" title={name}>{name}</span>
        <SaveStatus />
      </div>
      <div className="top-end">
        <IconButton icon="undo" label="Undo" keys="Cmd or Ctrl Z" disabled={!canUndo} onClick={() => editor.undo()} />
        <IconButton icon="redo" label="Redo" keys="Shift Cmd or Ctrl Z" disabled={!canRedo} onClick={() => editor.redo()} />
        <ZoomControl />
        <ThemeButton />
        <IconButton icon="sliders" label={rightOpen ? "Hide properties" : "Show properties"} aria-pressed={rightOpen} onClick={() => editor.set({ rightOpen: !rightOpen, ...(narrow() ? { leftOpen: false } : {}) })} />
      </div>
    </header>
  );
}
