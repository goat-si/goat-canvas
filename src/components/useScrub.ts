import { isImeKey } from "../interaction/ime.ts";
import { type MouseEvent, type PointerEvent, useEffect, useRef } from "react";
import { addToNumber, dragAmount } from "./number.ts";

const DRAG_START = 3;

interface Scrub {
  readonly step: number;
  /** The text the drag starts from. */
  readonly read: () => string;
  readonly onText: (text: string) => void;
  readonly onEnd: (commit: boolean) => void;
  /** A press without a drag. */
  readonly onPress?: () => void;
}

/** Sideways drag on a label or a field changes its number. Escape takes the change back. */
export function useScrub(scrub: Scrub | null) {
  const latest = useRef(scrub);
  latest.current = scrub;
  const drag = useRef<{ pointerId: number; x: number; from: string; moved: boolean; scrub: Scrub; stop: () => void } | null>(null);
  if (drag.current && scrub) drag.current.scrub = scrub;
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
  useEffect(() => () => finish.current(false), []);
  const off = scrub === null;
  // Locked or deselected in the middle of a drag: there is nobody left to let go of it.
  useEffect(() => {
    if (off) finish.current(false);
  }, [off]);
  if (!scrub) return {};
  const own = (event: PointerEvent) => event.pointerId === drag.current?.pointerId;
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (drag.current || event.button !== 0 || document.activeElement === event.currentTarget) return;
      const element = event.currentTarget;
      const { pointerId } = event;
      if (element instanceof HTMLInputElement) event.preventDefault();
      element.setPointerCapture(pointerId);
      const onKey = (key: KeyboardEvent) => {
        if (isImeKey(key) || key.key !== "Escape") return;
        key.preventDefault();
        key.stopImmediatePropagation();
        finish.current(false);
      };
      addEventListener("keydown", onKey, true);
      dragged.current = false;
      drag.current = {
        pointerId, x: event.clientX, from: scrub.read(), moved: false, scrub,
        stop: () => {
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
      latest.current?.onText(addToNumber(now.from, dragAmount(distance, scrub.step, event)));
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
