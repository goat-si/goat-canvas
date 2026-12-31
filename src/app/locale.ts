import { useSyncExternalStore } from "react";
import { readPreference, writePreference } from "./preferences.ts";

export type Locale = "en" | "ko";

const STUDIO_KEYS = ["studio-locale", "locale"] as const;
const listeners = new Set<() => void>();
let current: Locale = initialLocale();

const KO: Readonly<Record<string, string>> = {
  "Your designs could not be read": "디자인을 읽을 수 없습니다",
  "Nothing was changed or deleted. The storage answered: {detail}": "변경되거나 삭제된 항목은 없습니다. 저장소 응답은 다음과 같습니다: {detail}",
  "Try again": "다시 시도",
  "Opening your canvas": "캔버스를 여는 중",
  "Canvas. Use the layer list to reach every layer by keyboard": "캔버스. 키보드로 모든 레이어에 접근하려면 레이어 목록을 사용하세요",
  "Hide minimap": "미니맵 숨기기",
  "Show minimap": "미니맵 표시",
  "This page is empty": "이 페이지는 비어 있습니다",
  "Start with an artboard. You can also draw one with F, or paste HTML.": "아트보드로 시작하세요. F 키로 그리거나 HTML을 붙여넣을 수도 있습니다.",
  "Starter templates": "시작 템플릿",
  "Insert a block": "블록 삽입",
  "Tools": "도구",
  Select: "선택",
  "Move around": "이동",
  Artboard: "아트보드",
  Box: "상자",
  Text: "텍스트",
  Comment: "댓글",
  "Insert or run a command": "명령 삽입 또는 실행",
  "Search blocks, artboards and actions": "블록, 아트보드, 작업 검색",
  "Blocks, artboards, commands": "블록, 아트보드, 명령",
  Commands: "명령",
  Blocks: "블록",
  Actions: "작업",
  "Browse starter templates": "시작 템플릿 둘러보기",
  Section: "섹션",
  Element: "요소",
  "Import HTML or paste code": "HTML 또는 코드 가져오기",
  "Present current artboard": "현재 아트보드 프레젠테이션",
  "Show keyboard shortcuts": "키보드 단축키 보기",
  "Switch to {next} theme": "{next} 테마로 전환",
  "Zoom to fit": "화면에 맞추기",
  "Zoom to selection": "선택 영역 확대",
  "Zoom to 100%": "100%로 확대",
  "Copy React + Tailwind": "React + Tailwind 복사",
  "Copy HTML": "HTML 복사",
  "Show code": "코드 보기",
  "Hide panels": "패널 숨기기",
  "Show panels": "패널 표시",
  "Nothing matches \"{query}\". Try \"button\", \"mobile\" or \"theme\".": "\"{query}\"에 해당하는 항목이 없습니다. \"button\", \"mobile\", \"theme\"를 입력해 보세요.",
  Choose: "선택",
  Run: "실행",
  "Color palette": "색상 팔레트",
  Layers: "레이어",
  found: "개 찾음",
  "Pages and layers": "페이지 및 레이어",
  Pages: "페이지",
  "Add page": "페이지 추가",
  "Page name": "페이지 이름",
  Rename: "이름 변경",
  "Search layers": "레이어 검색",
  "This page has no artboards yet.": "이 페이지에는 아직 아트보드가 없습니다.",
  "No layer matches \"{query}\".": "\"{query}\"에 해당하는 레이어가 없습니다.",
  "Selected layer": "선택한 레이어",
  "Move up": "위로 이동",
  "Move down": "아래로 이동",
  "Unlock layer": "레이어 잠금 해제",
  "Lock layer": "레이어 잠금",
  "Show layer": "레이어 표시",
  "Hide layer": "레이어 숨기기",
  "Properties": "속성",
  Design: "디자인",
  Code: "코드",
  Comments: "댓글",
  "No comments on this page yet.": "이 페이지에는 아직 댓글이 없습니다.",
  "Every comment on this page is resolved.": "이 페이지의 모든 댓글이 해결되었습니다.",
  "Place a comment": "댓글 달기",
  Reopen: "다시 열기",
  Resolve: "해결",
  "Show {count} resolved": "해결된 댓글 {count}개 표시",
  "Show properties": "속성 표시",
  "Hide properties": "속성 숨기기",
  "Show layers": "레이어 표시",
  "Hide layers": "레이어 숨기기",
  "Present": "프레젠테이션",
  "Undo": "실행 취소",
  "Redo": "다시 실행",
  "Zoom out": "축소",
  "Zoom in": "확대",
  "Zoom options": "확대/축소 옵션",
  Zoom: "확대/축소",
  "Fit all artboards": "모든 아트보드 맞추기",
  "Fit selection": "선택 영역 맞추기",
  "Dot grid": "점 격자",
  "Mouse wheel": "마우스 휠",
  "Detect mouse or trackpad": "마우스 또는 트랙패드 감지",
  "Always zoom": "항상 확대/축소",
  "Always scroll": "항상 스크롤",
  "Theme: {theme}. Switch to {next}": "테마: {theme}. {next}(으)로 전환",
  "Saved": "저장됨",
  "Saving": "저장 중",
  "Unsaved changes": "저장되지 않은 변경",
  "Not saved": "저장되지 않음",
  "Stored in GOAT": "GOAT에 저장됨",
  "Stored in this browser": "이 브라우저에 저장됨",
  "Insert, templates, commands": "삽입, 템플릿, 명령",
  "Insert & search": "삽입 및 검색",
  "Send to GOAT Chat": "GOAT Chat으로 보내기",
  "Actions for the selection": "선택 항목 작업",
  Duplicate: "복제",
  Delete: "삭제",
  "Comment on this layer": "이 레이어에 댓글",
  "Copy React and Tailwind": "React와 Tailwind 복사",
  "Locked layers cannot be deleted": "잠긴 레이어는 삭제할 수 없습니다",
  "Keyboard shortcuts": "키보드 단축키",
  "Close shortcuts": "단축키 닫기",
  Close: "닫기",
  "Component actions": "컴포넌트 작업",
  "Template language": "템플릿 언어",
  English: "English",
  "Change language to Korean": "한국어로 변경",
  "Change language to English": "영어로 변경",
  "Change all four sides together": "네 면을 함께 변경",
  Arrange: "정렬",
  "Align left edges": "왼쪽 가장자리 맞춤",
  "Align centers": "가운데 맞춤",
  "Align right edges": "오른쪽 가장자리 맞춤",
  "Align top edges": "위쪽 가장자리 맞춤",
  "Align middles": "중간 맞춤",
  "Align bottom edges": "아래쪽 가장자리 맞춤",
  "Distribute across": "가로로 균등 배치",
  "Distribute down": "세로로 균등 배치",
  "Auto tidy-up": "자동 정돈",
  "Select three or more": "세 개 이상 선택하세요",
  Locked: "잠김",
  "Select only artboards, or only layers": "아트보드만 또는 레이어만 선택하세요",
  "Select all items in the flex group": "플렉스 그룹의 모든 항목을 선택하세요",
  "Set Place to Free, or put it in a row or column": "배치를 자유로 설정하거나 행 또는 열에 넣으세요",
  "Alignment": "정렬",
  "Top left": "왼쪽 위",
  "Top center": "가운데 위",
  "Top right": "오른쪽 위",
  "Middle left": "왼쪽 가운데",
  "Middle right": "오른쪽 가운데",
  "Bottom left": "왼쪽 아래",
  "Bottom center": "가운데 아래",
  "Bottom right": "오른쪽 아래",
  Align: "맞춤",
  Gap: "간격",
  Fill: "채우기",
  Space: "공간",
  Layout: "레이아웃",
  "Auto layout": "자동 레이아웃",
  Place: "배치",
  "In line": "흐름 안",
  Free: "자유",
  Direction: "방향",
  Off: "끔",
  Row: "행",
  Column: "열",
  Spacing: "간격",
  Margin: "바깥 여백",
  Padding: "안쪽 여백",
  "Text content": "텍스트 내용",
  "Text color": "텍스트 색상",
  Font: "글꼴",
  Weight: "굵기",
  "Font size": "글꼴 크기",
  "Line height": "줄 높이",
  "Letter spacing": "자간",
  "Text align": "텍스트 정렬",
  Inherited: "상속",
  Mixed: "여러 값",
  "Not set": "설정 안 됨",
  Sans: "고딕",
  Serif: "명조",
  Mono: "고정폭",
  Rounded: "둥근 글꼴",
  Geometric: "기하학적",
  Grotesque: "그로테스크",
  "Old style": "올드 스타일",
  Left: "왼쪽",
  Center: "가운데",
  Right: "오른쪽",
  Justify: "양쪽 맞춤",
  Instant: "즉시",
  Fade: "페이드",
  Slide: "슬라이드",
  Prototype: "프로토타입",
  "Link to": "연결 대상",
  Transition: "전환",
  "No destination": "대상 없음",
  "Missing destination": "대상 없음",
  Component: "컴포넌트",
  instance: "인스턴스",
  instances: "인스턴스",
  layer: "레이어",
  layers: "레이어",
  changed: "변경됨",
  Linked: "연결됨",
  "Add an unlocked artboard to place an instance.": "인스턴스를 배치하려면 잠기지 않은 아트보드를 추가하세요.",
  "Master unavailable": "마스터를 사용할 수 없음",
  Instance: "인스턴스",
  "Create instance": "인스턴스 만들기",
  "Go to master component": "마스터 컴포넌트로 이동",
  "Detach instance": "인스턴스 분리",
  Overrides: "재정의",
  Visible: "표시",
  Overridden: "재정의됨",
  "Import HTML": "HTML 가져오기",
  "Paste HTML or choose a file. Inline CSS and supported Tailwind utilities become editable layers. Scripts, style sheets and external images are removed.": "HTML을 붙여넣거나 파일을 선택하세요. 인라인 CSS와 지원되는 Tailwind 유틸리티가 편집 가능한 레이어가 됩니다. 스크립트, 스타일시트, 외부 이미지는 제거됩니다.",
  "HTML code": "HTML 코드",
  "Choose file": "파일 선택",
  "New artboard": "새 아트보드",
  Cancel: "취소",
  Import: "가져오기",
  "Nothing in it can be drawn": "그릴 수 있는 내용이 없습니다",
  "Present preview": "프레젠테이션 미리보기",
  "Previous artboard": "이전 아트보드",
  "Next artboard": "다음 아트보드",
  "Close present preview": "프레젠테이션 미리보기 닫기",
  "No artboards on this page": "이 페이지에는 아트보드가 없습니다",
  Artboards: "아트보드",
  "Exit": "나가기",
  "Your name": "이름",
  Reply: "답글",
  "Write a comment": "댓글을 입력하세요",
  "New comment": "새 댓글",
  "Delete comment": "댓글 삭제",
  Dismiss: "닫기",
  "Show text": "텍스트 보기",
  Retry: "다시 시도",
  "Copy this text before closing the window.": "창을 닫기 전에 이 텍스트를 복사하세요.",
  "Try to copy again": "다시 복사",
  "Restore copy": "복사본 복원",
  "Discard copy": "복사본 삭제",
  Show: "보기",
  "Dismiss change notice": "변경 알림 닫기",
  "No storage": "저장소 없음",
  "This browser": "이 브라우저",
  "All changes stored": "모든 변경 저장됨",
  "Storing changes": "변경 저장 중",
  "Waiting to store": "저장 대기 중",
  "Changes are not stored": "변경 사항이 저장되지 않음",
  "Closing this window loses the work": "이 창을 닫으면 작업이 사라집니다",
  "Live, all changes stored": "실시간 저장 중",
};

function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "ko";
}

function browserLocale(): Locale {
  return typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
}

function initialLocale(): Locale {
  for (const key of STUDIO_KEYS) {
    const stored = readPreference(key);
    if (isLocale(stored)) return stored;
  }
  return browserLocale();
}

export function readStudioLocale(): Locale {
  for (const key of STUDIO_KEYS) {
    const stored = readPreference(key);
    if (isLocale(stored)) return stored;
  }
  return current;
}

export function readGalleryLocale(studio = readStudioLocale()): Locale {
  const stored = readPreference("template-locale");
  return isLocale(stored) ? stored : studio;
}

export function readGalleryOverride(): Locale | null {
  const stored = readPreference("template-locale");
  return isLocale(stored) ? stored : null;
}

export function setStudioLocale(locale: Locale): void {
  current = locale;
  writePreference("studio-locale", locale);
  writePreference("locale", locale);
  for (const listener of [...listeners]) listener();
}

export function setGalleryLocale(locale: Locale): void {
  writePreference("template-locale", locale);
}

export function useLocale(): Locale {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => current,
    () => current,
  );
}

export function translate(key: string, locale: Locale = current, values: Readonly<Record<string, string | number>> = {}): string {
  const text = locale === "ko" ? (KO[key] ?? key) : key;
  return text.replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? `{${name}}`));
}

export function useT(): (key: string, values?: Readonly<Record<string, string | number>>) => string {
  const locale = useLocale();
  return (key, values) => translate(key, locale, values);
}
