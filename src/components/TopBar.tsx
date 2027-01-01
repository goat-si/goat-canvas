import { isImeKey } from "../interaction/ime.ts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { setStudioLocale, useLocale, useT } from "../app/locale.ts";
import { type Theme, writePreference } from "../app/preferences.ts";
import type { WheelMode } from "../renderer/camera.ts";
import { saveStatusOf } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { chooseTheme } from "./commands.ts";
import { IconButton } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { mod, shiftMod } from "./keys.ts";

const NEXT_THEME: Record<Theme, Theme> = { light: "dark", dark: "system", system: "light" };
const THEME_ICON = { light: "sun", dark: "moon", system: "system" } as const;

function ThemeButton() {
  const { view } = useApp();
  const t = useT();
  const theme = useEditor((state) => state.theme);
  const next = NEXT_THEME[theme];
  return <IconButton icon={THEME_ICON[theme]} label={t("Theme: {theme}. Switch to {next}", { theme: t(theme), next: t(next) })} tip="down" className="theme-button" data-testid="theme" onClick={() => chooseTheme(view, next)} />;
}

function LocaleButton() {
  const locale = useLocale();
  const t = useT();
  const next = locale === "en" ? "ko" : "en";
  const label = t(locale === "en" ? "Change language to Korean" : "Change language to English");
  return <button type="button" className="locale-switch" lang={next} aria-label={label} title={label} data-testid="locale-switch" onClick={() => setStudioLocale(next)}>{locale === "en" ? "한국어" : "EN"}</button>;
}

function SaveStatus() {
  const t = useT();
  const status = useEditor(saveStatusOf);
  const storage = useEditor((state) => state.storage);
  let text = { saved: t("Saved"), saving: t("Saving"), unsaved: t("Unsaved changes"), error: t(status.detail ?? "Not saved") }[status.state];
  let title = storage?.kind === "goat" ? t("Stored in GOAT") : t("Stored in this browser");
  if (storage?.kind === "memory") {
    text = t("Not saved");
    title = t("This window has no storage. Your work is lost when you close it");
  } else if (storage && !storage.optimistic) title = t("Stored in GOAT. This version of GOAT keeps only the last change if two windows edit the same artboard");
  const bad = status.state === "error" || storage?.kind === "memory";
  return <span className={`save-status${bad ? " is-bad" : status.state === "saved" ? " sr-only" : ""}`} role="status" title={status.detail ? t(status.detail) : title} data-testid="save-status" data-storage={storage?.kind}>{text}</span>;
}

const WHEEL: readonly (readonly [WheelMode, string])[] = [["auto", "Detect mouse or trackpad"], ["zoom", "Always zoom"], ["pan", "Always scroll"]];

function ZoomControl() {
  const { editor, view } = useApp();
  const t = useT();
  const dotGrid = useEditor((state) => state.dotGrid);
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
    if (isImeKey(event.nativeEvent)) return;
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
      <IconButton icon="minus" label={t("Zoom out")} keys={mod("−")} tip="down" className="wide-only" onClick={() => view.zoomBy(0.8)} />
      <button ref={trigger} type="button" className="zoom-value" aria-haspopup="menu" aria-expanded={open} aria-label={t("Zoom options")} onClick={() => setOpen(!open)}><span ref={label} data-testid="zoom" /></button>
      <IconButton icon="plus" label={t("Zoom in")} keys={mod("+")} tip="down" className="wide-only" onClick={() => view.zoomBy(1.25)} />
      {open && (
        <div className="menu" role="menu" aria-label={t("Zoom")} onKeyDown={onMenuKey}>
          <button type="button" role="menuitem" onClick={run(() => view.fitPage(true))}>{t("Fit all artboards")}<kbd>⇧1</kbd></button>
          <button type="button" role="menuitem" onClick={run(() => view.fitSelection())}>{t("Fit selection")}<kbd>⇧2</kbd></button>
          {[0.5, 1, 2].map((zoom) => <button key={zoom} type="button" role="menuitem" onClick={run(() => view.zoomTo(zoom))}>{zoom * 100}%</button>)}
          <hr />
          <button type="button" role="menuitemcheckbox" aria-checked={dotGrid} onClick={run(() => editor.set({ dotGrid: !dotGrid }))}>
            {t("Dot grid")}{dotGrid && <Icon name="check" />}<kbd>{mod("'")}</kbd>
          </button>
          <hr />
          <p id="wheel-label">{t("Mouse wheel")}</p>
          {WHEEL.map(([mode, name]) => (
            <button key={mode} type="button" role="menuitemradio" aria-checked={wheelMode === mode} onClick={run(() => {
              editor.set({ wheelMode: mode });
              writePreference("wheel", mode);
            })}>{t(name)}{wheelMode === mode && <Icon name="check" />}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function TopBar() {
  const { editor } = useApp();
  const t = useT();
  const leftOpen = useEditor((state) => state.leftOpen);
  const rightOpen = useEditor((state) => state.rightOpen);
  const canUndo = useEditor((state) => state.history.past.length > 0);
  const canRedo = useEditor((state) => state.history.future.length > 0);
  const name = useEditor((state) => state.doc.name);
  return (
    <header className="top-bar">
      <div className="top-start">
        <IconButton icon="layers" label={t(leftOpen ? "Hide layers" : "Show layers")} aria-pressed={leftOpen} tip="down" onClick={() => editor.togglePanel("left")} />
        <span className="doc-name" title={name}>{name}</span>
        <SaveStatus />
      </div>
      <button type="button" className="command-field" aria-haspopup="dialog" aria-label={t("Insert or run a command")} data-testid="open-palette" onClick={() => editor.set({ modal: "palette" })}>
        <Icon name="plus" /><span className="wide-label">{t("Insert, templates, commands")}</span><span className="compact-label">{t("Insert & search")}</span><span className="short-label">{t("Search")}</span><kbd>{mod("K")}</kbd>
      </button>
      <div className="top-end">
        <button type="button" className="button present-button" aria-label={t("Present")} aria-haspopup="dialog" title={`${t("Present")} (${mod("↵")})`} onClick={() => editor.set({ modal: "present" })}>
          <Icon name="play" /><span>{t("Present")}</span>
        </button>
        <IconButton icon="undo" label={t("Undo")} keys={mod("Z")} tip="down" disabled={!canUndo} onClick={() => editor.undo()} />
        <IconButton icon="redo" label={t("Redo")} keys={shiftMod("Z")} tip="down" disabled={!canRedo} onClick={() => editor.redo()} />
        <ZoomControl />
        <LocaleButton />
        <ThemeButton />
        <IconButton icon="sliders" label={t(rightOpen ? "Hide properties" : "Show properties")} aria-pressed={rightOpen} tip="down" onClick={() => editor.togglePanel("right")} />
      </div>
    </header>
  );
}
