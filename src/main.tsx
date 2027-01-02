import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { readWheelMode } from "./app/preferences.ts";
import { Session } from "./app/session.ts";
import { trackComposition } from "./interaction/ime.ts";
import { Editor } from "./state/editor.ts";
import { syncAppearance } from "./styles/goat2Palettes.ts";
import "./styles/app.css";
import "./styles/canvas.css";
import "./styles/panels.css";

function isEmbedded(): boolean {
  if (typeof window === "undefined") return false;
  if (window.goat) return true;
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

if (isEmbedded()) document.documentElement.dataset.embedded = "true";
trackComposition(document);
const editor = new Editor();
editor.set({ wheelMode: readWheelMode() });
syncAppearance(
  (theme, palette) => editor.set({ theme, palette }),
  () => editor.toast("Could not follow the host theme", { detail: "You can still choose a palette here." }),
);
const session = new Session(editor);
void session.start();

createRoot(document.getElementById("app")!).render(
  <StrictMode>
    <ErrorBoundary editor={editor}>
      <App editor={editor} onRetry={() => void session.start()} />
    </ErrorBoundary>
  </StrictMode>,
);
