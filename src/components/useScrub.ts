import { isImeKey } from "../interaction/ime.ts";
import { type MouseEvent, type PointerEvent, useLayoutEffect, useRef } from "react";
import { addToNumber, dragAmount } from "./number.ts";

const DRAG_START = 3;

interface Scrub {
  readonly step: number;
  /** The text the drag starts from. */
  readonly read: () => string;
  /** Track handles map travel to their track width instead of a fixed pixel step. */
  readonly fromDistance?: (start: number, distance: number) => number;
  readonly onText: (text: string) => void;
  readonly onEnd: (commit: boolean) => void;
  /** A press without a drag. */
  readonly onPress?: () => void;
}

/** Sideways drag on a label or a field changes its number. Escape takes the change back. */
export function useScrub(scrub: Scrub | null) {
  const drag = useRef<{ element: HTMLElement; pointerId: number; x: number; from: string; moved: boolean; scrub: Scrub; stop: () => void } | null>(null);
  const dragged = useRef(false);
  const end = (commit: boolean) => {
    const now = drag.current;
    if (!now) return;
    drag.current = null;
    now.stop();
    dragged.current = now.moved;
    if (now.moved) now.scrub.onEnd(commit);
    else if (commit) now.scrub.onPress?.();
  };
  const finish = useRef(end);
  finish.current = end;
  useLayoutEffect(() => () => finish.current(false), []);
  // Labels still receive pointer events when a lock disables their fieldset.
  useLayoutEffect(() => {
    if (!drag.current) return;
    if (!scrub || drag.current.element.closest("fieldset:disabled")) finish.current(false);
    else drag.current.scrub = scrub;
  });
  if (!scrub) return {};
  const own = (event: PointerEvent) => event.pointerId === drag.current?.pointerId;
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (drag.current || event.button !== 0) return;
      const element = event.currentTarget;
      if (element.closest("fieldset:disabled") || (element instanceof HTMLInputElement && document.activeElement === element)) return;
      const { pointerId } = event;
      if (element instanceof HTMLInputElement) event.preventDefault();
      element.setPointerCapture(pointerId);
      const onKey = (key: KeyboardEvent) => {
        if (isImeKey(key) || key.key !== "Escape") return;
        key.preventDefault();
        key.stopImmediatePropagation();
        finish.current(false);
      };
      const cancel = () => finish.current(false);
      addEventListener("blur", cancel);
      addEventListener("keydown", onKey, true);
      dragged.current = false;
      drag.current = {
        element, pointerId, x: event.clientX, from: scrub.read(), moved: false, scrub,
        stop: () => {
          removeEventListener("blur", cancel);
          removeEventListener("keydown", onKey, true);
          if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
        },
      };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const now = drag.current;
      if (!now || !own(event)) return;
      const distance = event.clientX - now.x;
      if (!now.moved && Math.abs(distance) < DRAG_START) return;
      now.moved = true;
      scrub.onText(scrub.fromDistance
        ? String(scrub.fromDistance(Number(now.from), distance))
        : addToNumber(now.from, dragAmount(distance, scrub.step, event)));
    },
    onPointerUp: (event: PointerEvent) => own(event) && end(true),
    onPointerCancel: (event: PointerEvent) => own(event) && end(false),
    onLostPointerCapture: (event: PointerEvent) => own(event) && end(false),
    onClick: (event: MouseEvent) => {
      if (dragged.current) event.preventDefault();
      dragged.current = false;
    },
  };
}
