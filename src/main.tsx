import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { readWheelMode } from "./app/preferences.ts";
import { Session } from "./app/session.ts";
import { trackComposition } from "./interaction/ime.ts";
import { Editor } from "./state/editor.ts";
import { syncAppearance } from "./styles/goat2Palettes.ts";
import "./styles/app.css";
import "./styles/canvas.css";
import "./styles/panels.css";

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
    <App editor={editor} onRetry={() => void session.start()} />
  </StrictMode>,
);
