import { useT } from "../app/locale.ts";
import { isImeKey } from "../interaction/ime.ts";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef } from "react";
import type { PanelSide } from "../state/editor.ts";
import { useApp } from "../state/useEditor.ts";

const LOWEST = 28;
const HIGHEST = 78;
/** Pulled below this share of the window, the sheet closes. */
const CLOSES = 18;
let share = 50;

/** The top edge of a panel in a narrow window, where the panel is a sheet under the canvas. */
export function SheetGrip({ side }: { side: PanelSide }) {
  const t = useT();
  const { editor } = useApp();
  const grip = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; from: number } | null>(null);
  // The size is written straight to the page, so that dragging needs no React work.
  const size = (next: number) => {
    const element = grip.current!;
    element.closest<HTMLElement>(".workspace")!.style.setProperty("--sheet", `${next}vh`);
    element.setAttribute("aria-valuenow", String(Math.round(next)));
  };
  useEffect(() => size(share), []);
  const settle = (next: number) => {
    if (next < CLOSES) editor.togglePanel(side);
    else {
      share = Math.min(HIGHEST, Math.max(LOWEST, next));
      size(share);
    }
  };
  const at = (event: PointerEvent) => drag.current!.from + ((drag.current!.y - event.clientY) / innerHeight) * 100;
  const onKey = (event: KeyboardEvent) => {
    if (isImeKey(event.nativeEvent)) return;
    const next = { ArrowUp: share + 6, ArrowDown: share - 6, Home: LOWEST, End: HIGHEST }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    settle(Math.max(LOWEST, next));
  };
  return (
    <div ref={grip} className="sheet-grip" role="separator" tabIndex={0} aria-orientation="horizontal" aria-label={t("Panel height")} aria-valuemin={LOWEST} aria-valuemax={HIGHEST} aria-valuenow={share} onKeyDown={onKey}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { y: event.clientY, from: share };
      }}
      onPointerMove={(event) => drag.current && size(Math.min(HIGHEST, Math.max(8, at(event))))}
      onPointerUp={(event) => {
        if (!drag.current) return;
        const next = at(event);
        drag.current = null;
        settle(next);
      }}
      onPointerCancel={() => {
        drag.current = null;
        size(share);
      }} />
  );
}
