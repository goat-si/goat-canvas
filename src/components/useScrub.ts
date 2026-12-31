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
  const drag = useRef<{ x: number; from: string; moved: boolean; stop: () => void } | null>(null);
  const dragged = useRef(false);
  const end = (commit: boolean) => {
    const now = drag.current;
    if (!now) return;
    drag.current = null;
    now.stop();
    dragged.current = now.moved;
    if (now.moved) latest.current?.onEnd(commit);
    else if (commit) latest.current?.onPress?.();
  };
  const finish = useRef(end);
  finish.current = end;
  useEffect(() => () => finish.current(false), []);
  if (!scrub) return {};
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || document.activeElement === event.currentTarget) return;
      const element = event.currentTarget;
      const { pointerId } = event;
      if (element instanceof HTMLInputElement) event.preventDefault();
      element.setPointerCapture(pointerId);
      const onKey = (key: KeyboardEvent) => {
        if (key.key !== "Escape") return;
        key.preventDefault();
        key.stopImmediatePropagation();
        finish.current(false);
      };
      addEventListener("keydown", onKey, true);
      dragged.current = false;
      drag.current = {
        x: event.clientX, from: scrub.read(), moved: false,
        stop: () => {
          removeEventListener("keydown", onKey, true);
          if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
        },
      };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const now = drag.current;
      if (!now) return;
      const distance = event.clientX - now.x;
      if (!now.moved && Math.abs(distance) < DRAG_START) return;
      now.moved = true;
      latest.current?.onText(addToNumber(now.from, dragAmount(distance, scrub.step, event)));
    },
    onPointerUp: () => end(true),
    onPointerCancel: () => end(false),
    onLostPointerCapture: () => end(false),
    onClick: (event: MouseEvent) => {
      if (dragged.current) event.preventDefault();
      dragged.current = false;
    },
  };
}
