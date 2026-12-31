import { createContext, useContext, useRef, useSyncExternalStore } from "react";
import type { CanvasView } from "../interaction/canvasView.ts";
import type { Editor, EditorState } from "./editor.ts";

export interface AppContext {
  readonly editor: Editor;
  readonly view: CanvasView;
}

const Context = createContext<AppContext | null>(null);
export const AppProvider = Context.Provider;

export function useApp(): AppContext {
  const app = useContext(Context);
  if (!app) throw new Error("AppProvider is missing");
  return app;
}

/** Reads a part of the editor. The component renders again only when that part changes. */
export function useEditor<T>(select: (state: EditorState) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const { editor } = useApp();
  const last = useRef<{ state: EditorState; value: T } | null>(null);
  return useSyncExternalStore(editor.subscribe, () => {
    if (last.current?.state === editor.state) return last.current.value;
    const value = select(editor.state);
    last.current = { state: editor.state, value: last.current && equal(last.current.value, value) ? last.current.value : value };
    return last.current.value;
  });
}
