import { applyTheme, type Theme, toolRail } from "../app/preferences.ts";
import { copyCode } from "../interaction/clipboard.ts";
import type { CanvasView } from "../interaction/canvasView.ts";
import { ARTBOARDS, BLOCKS } from "./blocks.ts";
import { componentActions, insertInstanceCommands } from "./componentActions.ts";
import { rank } from "./fuzzy.ts";
import type { IconName } from "./icons.tsx";
import { addArtboard, insertLayer } from "./insert.ts";
import { mod, shiftMod } from "./keys.ts";
import { chooseToolRail, railFits } from "./railLayout.ts";

export interface Command {
  readonly id: string;
  readonly group: "Blocks" | "Artboards" | "Actions" | "Pages";
  readonly label: string;
  readonly icon: IconName;
  readonly hint?: string;
  readonly keys?: string;
  readonly words?: string;
  run(): void;
}

export function chooseTheme(view: CanvasView, theme: Theme): void {
  applyTheme(theme);
  view.editor.set({ theme });
}
/** What a person sees now, also when the system decides. */
export const isDark = (theme: Theme): boolean => theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

export function listCommands(view: CanvasView): Command[] {
  const { editor } = view;
  const { doc, pageId, selection, theme, leftOpen, rightOpen, history } = editor.state;
  const single = selection.length === 1 ? selection[0]! : null;
  const rail = toolRail.read() === "on";
  const next = isDark(theme) ? "light" : "dark";
  const action = (id: string, label: string, icon: IconName, run: () => void, more: Partial<Command> = {}): Command => ({ id, group: "Actions", label, icon, run, ...more });
  return [
    { id: "templates", group: "Blocks", label: "Browse starter templates", icon: "block", hint: "English / 한국어", words: "gallery landing pricing onboarding dashboard poster social OG 템플릿 대시보드 포스터 가격표", run: () => editor.set({ modal: "templates" }) },
    ...BLOCKS.map((block): Command => ({ id: `block-${block.name.toLowerCase().replace(/\s+/g, "-")}`, group: "Blocks", label: block.name, icon: block.wide ? "block" : "box", hint: block.wide ? "Section" : "Element", words: `insert add ${block.words}`, run: () => insertLayer(editor, view, block) })),
    ...ARTBOARDS.map((size): Command => ({ id: `board-${size.width}`, group: "Artboards", label: `${size.name} ${size.width}`, icon: "frame", hint: `${size.width} × ${size.height}`, words: `insert add new artboard frame screen social share image ${size.width}x${size.height}`, run: () => addArtboard(editor, view, size) })),
    ...(single ? [...componentActions(view, single), ...insertInstanceCommands(view, single)] : []),
    action("import", "Import HTML or paste code", "code", () => editor.set({ modal: "import" }), { words: "insert file upload markup" }),
    action("present", "Present current artboard", "play", () => editor.set({ modal: "present" }), { keys: mod("↵"), words: "prototype preview play" }),
    action("shortcuts", "Show keyboard shortcuts", "command", () => editor.set({ modal: "shortcuts" }), { keys: "?", words: "help keys hotkeys 단축키" }),
    action("theme", `Switch to ${next} theme`, next === "dark" ? "moon" : "sun", () => chooseTheme(view, next), { words: "toggle appearance mode color dark light" }),
    ...(railFits() ? [action("tool-rail", rail ? "Use the top bar" : "Use the vertical tool rail", "sliders", () => chooseToolRail(!rail), { words: "layout toolbar sidebar full tab" })] : []),
    action("fit", "Zoom to fit", "fit", () => view.fitPage(true), { keys: "⇧1", words: "view all artboards" }),
    ...(selection.length > 0 ? [action("fit-selection", "Zoom to selection", "fit", () => view.fitSelection(), { keys: "⇧2", words: "view" })] : []),
    action("actual", "Zoom to 100%", "search", () => view.zoomTo(1), { keys: mod("0"), words: "view actual size" }),
    ...(single ? [
      action("copy-react", "Copy React + Tailwind", "copy", () => void copyCode(editor, single, "react"), { words: "code export jsx tsx" }), action("copy-html", "Copy HTML", "copy", () => void copyCode(editor, single, "html"), { words: "code export inline css" })
    ] : []),
    action("code", "Show code", "code", () => editor.openRight("code"), { words: "react tailwind html export download" }),
    action("layers", leftOpen ? "Hide layers" : "Show layers", "layers", () => editor.togglePanel("left"), { words: "left panel sidebar pages" }),
    action("properties", rightOpen ? "Hide properties" : "Show properties", "sliders", () => editor.togglePanel("right"), { words: "right panel sidebar inspector design" }),
    action("panels", leftOpen || rightOpen ? "Hide panels" : "Show panels", "layers", () => editor.togglePanels(), { keys: mod("\\"), words: "focus sidebar" }),
    ...(history.past.length > 0 ? [action("undo", "Undo", "undo", () => editor.undo(), { keys: mod("Z") })] : []),
    ...(history.future.length > 0 ? [action("redo", "Redo", "redo", () => editor.redo(), { keys: shiftMod("Z") })] : []),
    action("page-add", "Add page", "plus", () => editor.addPage(), { words: "new" }),
    action("page-copy", "Duplicate this page", "copy", () => editor.duplicatePage(pageId), { words: "page copy" }),
    ...doc.pages.filter((page) => page.id !== pageId).map((page): Command => ({ id: `page-${page.id}`, group: "Pages", label: page.name, icon: "file", words: "go to open switch page", run: () => editor.openPage(page.id) })),
  ];
}

export interface CommandGroup {
  readonly name: Command["group"];
  readonly commands: readonly Command[];
}

/** Best matches first, and each group in the order of its best match. Without a query everything stays in place. */
export function searchCommands(commands: readonly Command[], query: string): CommandGroup[] {
  const found = commands.map((command, order) => ({ command, order, score: rank(query, command.label, `${command.words ?? ""} ${command.group}`) }))
    .filter((item): item is typeof item & { score: number } => item.score !== null)
    .sort((a, b) => b.score - a.score || a.order - b.order);
  const groups = new Map<Command["group"], Command[]>();
  for (const { command } of found) groups.set(command.group, [...(groups.get(command.group) ?? []), command]);
  return [...groups].map(([name, list]) => ({ name, commands: list }));
}
