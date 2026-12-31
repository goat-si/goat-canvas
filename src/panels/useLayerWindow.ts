import { type RefObject, useLayoutEffect, useState } from "react";

// A row has a fixed CSS height, which changes with pointer density. Keep extra rows
// above and below the scrollport so a wheel step normally needs no new elements.
const OVERSCAN = 8;
const THRESHOLD = 96;

export function useLayerWindow(list: RefObject<HTMLUListElement | null>, indices: ReadonlyMap<string, number>,
  selected: string | undefined, renaming: string | null, dragging: string | null) {
  const count = indices.size;
  const active = indices.get(selected ?? "") ?? 0;
  const large = count > THRESHOLD;
  const [range, setRange] = useState({ start: 0, end: 40, step: 0 });
  useLayoutEffect(() => {
    const element = list.current;
    if (!element || !large) return;
    const update = () => {
      const step = element.querySelector<HTMLElement>(".row")?.offsetHeight;
      if (!step) return;
      const start = Math.max(0, Math.floor(element.scrollTop / step) - OVERSCAN);
      const end = Math.ceil((element.scrollTop + element.clientHeight) / step) + OVERSCAN;
      setRange((now) => now.start === start && now.end === end && now.step === step ? now : { start, end, step });
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    element.addEventListener("scroll", update);
    update();
    return () => {
      element.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [list, large]);

  const mounted: number[] = [];
  if (large) {
    // Keep the keyboard anchor, the live name field and the source of a native drag mounted.
    for (const index of [active, indices.get(renaming ?? ""), indices.get(dragging ?? "")]) {
      if (index !== undefined && (index < range.start || index >= range.end) && !mounted.includes(index)) mounted.push(index);
    }
  }
  const end = large ? Math.min(range.end, count) : count;
  for (let i = large ? range.start : 0; i < end; i++) mounted.push(i);
  mounted.sort((a, b) => a - b);
  const visible = mounted.map((index, i) => ({
    index,
    gap: (index - (mounted[i - 1] ?? -1) - 1) * range.step,
  }));
  return { active, visible, step: large ? range.step : 0, remaining: (count - (mounted.at(-1) ?? -1) - 1) * range.step };
}
