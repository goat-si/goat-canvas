import { useT } from "../app/locale.ts";
import { isImeKey } from "../interaction/ime.ts";
import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import type { PanelSide, SheetStage } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

const STAGES: readonly SheetStage[] = ["peek", "half", "expanded"];
const STAGE_PCT: Record<SheetStage, number> = { peek: 18, half: 45, expanded: 75 };
const STAGE_LABEL: Record<SheetStage, string> = { peek: "Peek", half: "Half", expanded: "Expanded" };
const PEEK_PX = 132;
const MIN_STAGE_PX = 96;
const DRAG_BIAS_PX = 24;
const TAP_THRESHOLD_PX = 4;

interface Detents {
  readonly peek: number;
  readonly half: number;
  readonly expanded: number;
  readonly closeBelow: number;
}

function measureDetents(workspace: HTMLElement): Detents {
  const topBar = workspace.querySelector<HTMLElement>(".top-bar");
  const avail = Math.max(200, workspace.clientHeight - (topBar?.offsetHeight ?? 36));
  const maxHeight = Math.max(120, avail - MIN_STAGE_PX);
  const peek = Math.min(PEEK_PX, Math.max(96, Math.round(avail * 0.32)), maxHeight);
  const half = Math.min(Math.round(window.innerHeight * 0.45), maxHeight);
  const expanded = Math.min(Math.round(window.innerHeight * 0.75), maxHeight);
  return { peek, half: Math.max(peek, half), expanded: Math.max(half, expanded), closeBelow: Math.round(peek * 0.55) };
}

function snapDetent(height: number, deltaY: number, fromStage: SheetStage, detents: Detents): SheetStage | "close" {
  if (height < detents.closeBelow) return "close";
  const index = STAGES.indexOf(fromStage);
  // A deliberate drag (>24px) advances at least one detent in the drag direction unless height already crosses another detent.
  const entries: readonly (readonly [SheetStage, number])[] = [
    ["peek", detents.peek],
    ["half", detents.half],
    ["expanded", detents.expanded],
  ];
  let nearest = entries[0]!;
  for (const entry of entries) {
    if (Math.abs(height - entry[1]) < Math.abs(height - nearest[1])) nearest = entry;
  }
  if (nearest[0] === fromStage && Math.abs(deltaY) >= DRAG_BIAS_PX) {
    const step = deltaY > 0 ? 1 : -1;
    const next = STAGES[Math.min(STAGES.length - 1, Math.max(0, index + step))]!;
    return next;
  }
  return nearest[0];
}

/** The top edge of a panel in a narrow dock or phone, where the panel is a 3-stage bottom sheet under the canvas. */
export function SheetGrip({ side }: { side: PanelSide }) {
  const t = useT();
  const { editor } = useApp();
  const stage = useEditor((state) => state.sheetStage);
  const grip = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; fromPx: number; fromStage: SheetStage; detents: Detents; moved: boolean } | null>(null);

  const clearInline = () => {
    const workspace = grip.current?.closest<HTMLElement>(".workspace");
    if (!workspace) return;
    delete workspace.dataset.sheetDragging;
    workspace.style.removeProperty("--sheet");
  };

  const setLiveHeight = (px: number) => {
    const workspace = grip.current?.closest<HTMLElement>(".workspace");
    if (!workspace) return;
    workspace.dataset.sheetDragging = "true";
    workspace.style.setProperty("--sheet", `${Math.round(px)}px`);
  };

  const onKey = (event: KeyboardEvent) => {
    if (isImeKey(event.nativeEvent)) return;
    const idx = STAGES.indexOf(stage);
    if (event.key === "ArrowUp") editor.setSheetStage(STAGES[Math.min(STAGES.length - 1, idx + 1)]!);
    else if (event.key === "ArrowDown") editor.setSheetStage(STAGES[Math.max(0, idx - 1)]!);
    else if (event.key === "Home") editor.setSheetStage("peek");
    else if (event.key === "End") editor.setSheetStage("expanded");
    else if (event.key === "Escape") editor.togglePanel(side);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const cancel = () => {
    if (!drag.current) return;
    drag.current = null;
    clearInline();
  };

  return (
    <div
      ref={grip}
      className="sheet-grip"
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={t("Panel height")}
      aria-valuemin={STAGE_PCT.peek}
      aria-valuemax={STAGE_PCT.expanded}
      aria-valuenow={STAGE_PCT[stage]}
      aria-valuetext={t(STAGE_LABEL[stage])}
      data-testid="sheet-grip"
      onKeyDown={onKey}
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        const workspace = event.currentTarget.closest<HTMLElement>(".workspace");
        const panel = event.currentTarget.closest<HTMLElement>(".panel");
        if (!workspace || !panel) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const detents = measureDetents(workspace);
        drag.current = { y: event.clientY, fromPx: panel.getBoundingClientRect().height || detents[stage], fromStage: stage, detents, moved: false };
      }}
      onPointerMove={(event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current) return;
        const dy = current.y - event.clientY;
        if (!current.moved && Math.abs(dy) >= TAP_THRESHOLD_PX) current.moved = true;
        if (!current.moved) return;
        const nextPx = Math.min(current.detents.expanded + 24, Math.max(48, current.fromPx + dy));
        setLiveHeight(nextPx);
      }}
      onPointerUp={(event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current) return;
        drag.current = null;
        clearInline();
        if (!current.moved) {
          const next = STAGES[(STAGES.indexOf(current.fromStage) + 1) % STAGES.length]!;
          editor.setSheetStage(next);
          return;
        }
        const dy = current.y - event.clientY;
        const finalPx = current.fromPx + dy;
        const target = snapDetent(finalPx, dy, current.fromStage, current.detents);
        if (target === "close") editor.togglePanel(side);
        else editor.setSheetStage(target);
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
    />
  );
}
