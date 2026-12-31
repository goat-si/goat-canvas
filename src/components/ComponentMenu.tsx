import { useT } from "../app/locale.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isInside } from "../core/tree.ts";
import { isImeKey } from "../interaction/ime.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { canCreateComponent, componentActions, createComponent } from "./componentActions.ts";
import { Icon } from "./icons.tsx";
import "../styles/components.css";

type Menu = { id: string; x: number; y: number };

export function ComponentMenu() {
  const t = useT();
  const { view, editor } = useApp();
  const [at, setAt] = useState<Menu | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const available = useEditor(({ modal, dialog, editingId }) => !modal && !dialog && !editingId);
  const doc = useEditor(({ doc }) => doc);
  useEffect(() => {
    if (!available) {
      setAt(null);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey ||
        (event.code !== "KeyK" && event.key.toLowerCase() !== "k") || isImeKey(event)) return;
      const target = event.composedPath()[0];
      if (target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"))) return;
      const { selection, doc } = editor.state;
      if (selection.length !== 1 || !canCreateComponent(doc, selection[0]!)) return;
      event.preventDefault();
      setAt(null);
      createComponent(view, selection[0]!);
    };
    const onContext = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest("input, textarea, select, [contenteditable]")) return;
      const { clientX: x, clientY: y } = event;
      const { selection, doc } = editor.state;
      let id = event.target.closest<HTMLElement>("[data-row]")?.dataset.row;
      if (!id && view.viewport.contains(event.target)) {
        const hit = event.target.closest<HTMLElement>("[data-label-for]")?.dataset.labelFor ?? view.stage.hit(x, y)?.id;
        if (hit) id = selection.length === 1 && isInside(doc, hit, selection[0]!) ? selection[0] : hit;
      }
      if (!id || !componentActions(view, id).length) return;
      event.preventDefault();
      editor.select([id]);
      setAt({ id, x, y });
    };
    window.addEventListener("contextmenu", onContext);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("contextmenu", onContext);
      window.removeEventListener("keydown", onKey);
    };
  }, [available, editor, view]);

  const actions = at && available && doc.nodes[at.id] ? componentActions(view, at.id) : [];
  useLayoutEffect(() => {
    const element = menu.current;
    if (!at || !element) return;
    element.showPopover();
    element.style.left = `${Math.max(6, Math.min(at.x, innerWidth - element.offsetWidth - 6))}px`;
    element.style.top = `${Math.max(6, Math.min(at.y, innerHeight - element.offsetHeight - 6))}px`;
    element.querySelector("button")?.focus({ preventScroll: true });
    const close = () => { if (!element.matches(":popover-open")) setAt(null); };
    element.addEventListener("toggle", close);
    return () => {
      element.removeEventListener("toggle", close);
      element.hidePopover();
    };
  }, [at]);
  if (!at || !actions.length) return null;
  return (
    <div ref={menu} popover="auto" role="menu" aria-label={t("Component actions")} className="menu component-menu"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (isImeKey(event.nativeEvent)) return;
        const items = Array.from(event.currentTarget.querySelectorAll("button"));
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
        } else if (event.key === "Tab") setAt(null);
      }}>
      {actions.map(({ id, label, icon, run, keys, hint }) => (
        <button key={id} type="button" role="menuitem" title={hint} onClick={() => { setAt(null); run(); }}>
          <Icon name={icon} />{t(label)}{keys && <kbd>{keys}</kbd>}
        </button>
      ))}
    </div>
  );
}
