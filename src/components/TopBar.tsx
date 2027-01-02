import { isImeKey } from "../interaction/ime.ts";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { type Locale, setStudioLocale, useLocale, useT } from "../app/locale.ts";
import { type Theme, writePreference } from "../app/preferences.ts";
import type { WheelMode } from "../renderer/camera.ts";
import { type PanelSide, saveStatusOf } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { chooseTheme } from "./commands.ts";
import { IconButton, type TipSide } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { mod, shiftMod } from "./keys.ts";
import { chooseToolRail, useRailFits } from "./railLayout.ts";
import { useMedia } from "./useMedia.ts";

const WHEEL: readonly (readonly [WheelMode, string])[] = [
  ["auto", "Detect mouse or trackpad"],
  ["zoom", "Always zoom"],
  ["pan", "Always scroll"],
];
const THEMES: readonly (readonly [Theme, string])[] = [
  ["light", "Light"],
  ["dark", "Dark"],
  ["system", "System"],
];
const LOCALES: readonly (readonly [Locale, string])[] = [
  ["en", "English"],
  ["ko", "한국어"],
];

export function SaveStatus() {
  const t = useT();
  const status = useEditor(saveStatusOf);
  const storage = useEditor((state) => state.storage);
  let text = { saved: t("Saved"), saving: t("Saving"), unsaved: t("Unsaved changes"), error: t(status.detail ?? "Not saved") }[status.state];
  let title = storage?.kind === "goat" ? t("Stored in GOAT") : t("Stored in this browser");
  if (storage?.kind === "memory") {
    text = t("Not saved");
    title = t("This window has no storage. Your work is lost when you close it");
  } else if (storage && !storage.optimistic) {
    title = t("Stored in GOAT. This version of GOAT keeps only the last change if two windows edit the same artboard");
  }
  const bad = status.state === "error" || storage?.kind === "memory";
  const visualState = bad ? "error" : status.state;
  const tip = status.detail ? t(status.detail) : `${text} · ${title}`;
  return (
    <span
      className={`save-status${bad ? " is-bad" : ""}`}
      data-state={visualState}
      role="status"
      title={tip}
      data-testid="save-status"
      data-storage={storage?.kind}
    >
      <span className="save-status-mark" aria-hidden="true" />
      <span className="sr-only">{text}</span>
    </span>
  );
}

/** Inline editable document name. Uncontrolled during editing so IME composition is never interrupted. */
export function DocName() {
  const { editor } = useApp();
  const t = useT();
  const name = useEditor((state) => state.doc.name);
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const pendingBlur = useRef(false);
  const done = useRef(false);

  useEffect(() => {
    if (!editing) return;
    done.current = false;
    composing.current = false;
    pendingBlur.current = false;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const raw = inputRef.current?.value ?? "";
    if (commit) editor.renameDoc(raw);
    setEditing(false);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        className="doc-name-input"
        defaultValue={name}
        aria-label={t("Document name")}
        data-testid="doc-name-input"
        spellCheck={false}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => {
          composing.current = false;
          if (pendingBlur.current) {
            pendingBlur.current = false;
            queueMicrotask(() => finish(true));
          }
        }}
        onBlur={() => {
          if (document.activeElement === inputRef.current) return;
          if (composing.current) {
            pendingBlur.current = true;
            setTimeout(() => {
              if (!done.current && document.activeElement !== inputRef.current) finish(true);
            }, 50);
            return;
          }
          finish(true);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (isImeKey(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            finish(true);
          } else if (event.key === "Escape") {
            event.preventDefault();
            finish(false);
          }
        }}
      />
    );
  }

  return (
    <button
      type="button"
      className="doc-name"
      title={name}
      aria-label={`${t("Document name")}: ${name}`}
      data-testid="doc-name"
      onClick={() => setEditing(true)}
    >
      <span>{name}</span>
    </button>
  );
}

function MenuDocName({ onCommitDone }: { readonly onCommitDone?: () => void }) {
  const { editor } = useApp();
  const t = useT();
  const name = useEditor((state) => state.doc.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    if (input && document.activeElement !== input && input.value !== name) {
      input.value = name;
    }
  }, [name]);

  const commit = () => {
    const raw = inputRef.current?.value ?? "";
    editor.renameDoc(raw);
    if (inputRef.current && !raw.trim()) inputRef.current.value = editor.state.doc.name;
  };

  return (
    <label className="menu-doc-name">
      <span className="sr-only">{t("Document name")}</span>
      <input
        ref={inputRef}
        type="text"
        defaultValue={name}
        aria-label={t("Document name")}
        data-testid="menu-doc-name-input"
        spellCheck={false}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => {
          if (!composing.current) commit();
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (isImeKey(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
            onCommitDone?.();
          } else if (event.key === "Escape") {
            event.preventDefault();
            if (inputRef.current) inputRef.current.value = name;
            onCommitDone?.();
          }
        }}
      />
    </label>
  );
}

/** In the rail only the number and its menu, which opens to the side. */
export function ZoomControl({ rail = false }: { rail?: boolean }) {
  const { view } = useApp();
  const t = useT();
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
      {!rail && <IconButton icon="minus" label={t("Zoom out")} keys={mod("−")} tip="down" className="wide-only" onClick={() => view.zoomBy(0.8)} />}
      <button ref={trigger} type="button" className="zoom-value" aria-haspopup="menu" aria-expanded={open} aria-label={t("Zoom options")} onClick={() => setOpen(!open)}><span ref={label} data-testid="zoom" /></button>
      {!rail && <IconButton icon="plus" label={t("Zoom in")} keys={mod("+")} tip="down" className="wide-only" onClick={() => view.zoomBy(1.25)} />}
      {open && (
        <div className="menu" role="menu" aria-label={t("Zoom")} onKeyDown={onMenuKey}>
          <button type="button" role="menuitem" onClick={run(() => view.fitPage(true))}>{t("Fit all artboards")}<kbd>⇧1</kbd></button>
          <button type="button" role="menuitem" onClick={run(() => view.fitSelection())}>{t("Fit selection")}<kbd>⇧2</kbd></button>
          {[0.5, 1, 2].map((zoom) => <button key={zoom} type="button" role="menuitem" onClick={run(() => view.zoomTo(zoom))}>{zoom * 100}%</button>)}
        </div>
      )}
    </div>
  );
}

export function CanvasMenu({ rail = false }: { rail?: boolean }) {
  const { editor, view } = useApp();
  const locale = useLocale();
  const t = useT();
  const dotGrid = useEditor((state) => state.dotGrid);
  const wheelMode = useEditor((state) => state.wheelMode);
  const theme = useEditor((state) => state.theme);
  const railFits = useRailFits();
  const narrow = useMedia("(width < 392px)");
  // Where the name is not on screen, the menu holds it.
  const withName = useEditor((state) => !state.leftOpen) && rail || narrow;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  const commitMenuInput = () => {
    const input = root.current?.querySelector<HTMLInputElement>('[data-testid="menu-doc-name-input"]');
    if (input && document.activeElement === input) {
      editor.renameDoc(input.value);
    }
  };
  const close = () => {
    commitMenuInput();
    setOpen(false);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>(".menu button")?.focus();
    const onPress = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) {
        commitMenuInput();
        setOpen(false);
      }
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
    if (event.target instanceof HTMLInputElement) return;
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
    <div className="canvas-menu" ref={root}>
      <IconButton
        ref={trigger}
        icon="more"
        label={t("More")}
        tip={rail ? "right" : "down"}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="canvas-menu"
        onClick={() => setOpen(!open)}
      />
      {open && (
        <div className="menu" role="menu" aria-label={t("Canvas options")} onKeyDown={onMenuKey}>
          {withName && (
            <>
              <MenuDocName onCommitDone={close} />
              <hr />
            </>
          )}
          <button type="button" role="menuitem" data-testid="menu-present" onClick={run(() => editor.set({ modal: "present" }))}>
            {t("Present")}<kbd>{mod("↵")}</kbd>
          </button>
          <button type="button" role="menuitemcheckbox" aria-checked={dotGrid} onClick={run(() => editor.set({ dotGrid: !dotGrid }))}>
            {t("Dot grid")}{dotGrid && <Icon name="check" />}<kbd>{mod("'")}</kbd>
          </button>
          {railFits && (
            <button type="button" role="menuitemcheckbox" aria-checked={rail} data-testid="menu-tool-rail" onClick={run(() => chooseToolRail(!rail))}>
              {t("Vertical tool rail")}{rail && <Icon name="check" />}
            </button>
          )}
          <button type="button" role="menuitem" data-testid="menu-shortcuts" onClick={run(() => editor.set({ modal: "shortcuts" }))}>
            {t("Keyboard shortcuts")}<kbd>?</kbd>
          </button>
          <hr />
          <p>{t("Theme")}</p>
          {THEMES.map(([mode, label]) => (
            <button key={mode} type="button" role="menuitemradio" aria-checked={theme === mode} data-testid={`theme-${mode}`} onClick={run(() => chooseTheme(view, mode))}>
              {t(label)}{theme === mode && <Icon name="check" />}
            </button>
          ))}
          <hr />
          <p>{t("Language")}</p>
          {LOCALES.map(([code, label]) => (
            <button key={code} type="button" role="menuitemradio" lang={code} aria-checked={locale === code} data-testid={`locale-${code}`} onClick={run(() => setStudioLocale(code))}>
              {label}{locale === code && <Icon name="check" />}
            </button>
          ))}
          <hr />
          <p id="wheel-label">{t("Mouse wheel")}</p>
          {WHEEL.map(([mode, label]) => (
            <button key={mode} type="button" role="menuitemradio" aria-checked={wheelMode === mode} onClick={run(() => {
              editor.set({ wheelMode: mode });
              writePreference("wheel", mode);
            })}>
              {t(label)}{wheelMode === mode && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PanelToggle({ side, tip }: { side: PanelSide; tip: TipSide }) {
  const { editor } = useApp();
  const open = useEditor((state) => (side === "left" ? state.leftOpen : state.rightOpen));
  const label = side === "left" ? (open ? "Hide layers" : "Show layers") : open ? "Hide properties" : "Show properties";
  return <IconButton icon={side === "left" ? "layers" : "sliders"} label={label} aria-pressed={open} tip={tip} onClick={() => editor.togglePanel(side)} />;
}

export function HistoryButtons({ tip }: { tip: TipSide }) {
  const { editor } = useApp();
  const canUndo = useEditor((state) => state.history.past.length > 0);
  const canRedo = useEditor((state) => state.history.future.length > 0);
  return (
    <>
      <IconButton icon="undo" label="Undo" keys={mod("Z")} tip={tip} disabled={!canUndo} onClick={() => editor.undo()} />
      <IconButton icon="redo" label="Redo" keys={shiftMod("Z")} tip={tip} disabled={!canRedo} onClick={() => editor.redo()} />
    </>
  );
}

export function TopBar() {
  const { editor } = useApp();
  const t = useT();
  return (
    <header className="top-bar">
      <div className="top-start">
        <PanelToggle side="left" tip="down" />
        <DocName />
        <SaveStatus />
      </div>
      <button type="button" className="command-field" aria-haspopup="dialog" aria-label={t("Insert or run a command")} data-testid="open-palette" onClick={() => editor.set({ modal: "palette" })}>
        <Icon name="plus" /><span className="wide-label">{t("Insert, templates, commands")}</span><span className="compact-label">{t("Insert & search")}</span><span className="short-label">{t("Search")}</span><kbd>{mod("K")}</kbd>
      </button>
      <div className="top-end">
        <button type="button" className="button present-button wide-only" aria-label={t("Present")} aria-haspopup="dialog" title={`${t("Present")} (${mod("↵")})`} onClick={() => editor.set({ modal: "present" })}>
          <Icon name="play" /><span>{t("Present")}</span>
        </button>
        <HistoryButtons tip="down" />
        <ZoomControl />
        <CanvasMenu />
        <PanelToggle side="right" tip="down" />
      </div>
    </header>
  );
}
