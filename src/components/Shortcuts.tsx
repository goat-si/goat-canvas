import { useApp } from "../state/useEditor.ts";
import { useT } from "../app/locale.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { altMod, mod, shiftMod } from "./keys.ts";

export const SHORTCUT_ROWS = [
  [mod("K"), "Insert or run a command", "명령 팔레트 열기"],
  [altMod("K"), "Create component", "컴포넌트 만들기"],
  [mod("↵"), "Present", "프레젠테이션 보기"],
  [shiftMod("↵"), "Send selection to GOAT Chat", "선택 항목을 GOAT Chat으로 보내기"],
  [mod("Z"), "Undo", "실행 취소"],
  [shiftMod("Z"), "Redo", "다시 실행"],
  [mod("D"), "Duplicate", "복제"],
  ["⇧1", "Fit all artboards", "모든 아트보드 맞추기"],
  ["⇧2", "Fit selection", "선택 영역 맞추기"],
  [mod("\\"), "Toggle panels", "패널 표시 전환"],
  ["V / H", "Select / pan", "선택 / 이동"],
  ["F / R / T", "Artboard / box / text", "아트보드 / 상자 / 텍스트"],
  ["C", "Add comment", "댓글 달기"],
  ["?", "Show shortcuts", "단축키 보기"],
  ["Esc", "Cancel or close", "취소 또는 닫기"],
] as const;

export function Shortcuts() {
  const { editor } = useApp();
  const t = useT();
  return (
    <Modal label={t("Keyboard shortcuts")} className="shortcuts" onClose={() => editor.set({ modal: null })}>
      <header>
        <h2>{t("Keyboard shortcuts")}</h2>
        <button type="button" className="icon-button" aria-label="Close shortcuts" data-autofocus="" onClick={() => editor.set({ modal: null })}><Icon name="close" /></button>
      </header>
      <dl className="shortcut-list" tabIndex={0} aria-label={t("Keyboard shortcuts")}>
        {SHORTCUT_ROWS.map(([keys, english]) => (
          <div className="shortcut-row" key={english}>
            <dt>{t(english)}</dt>
            <dd><kbd>{keys}</kbd></dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
