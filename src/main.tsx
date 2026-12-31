import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { readWheelMode } from "./app/preferences.ts";
import { Session } from "./app/session.ts";
import { Editor } from "./state/editor.ts";
import "./styles/app.css";
import "./styles/canvas.css";
import "./styles/panels.css";

const editor = new Editor();
editor.set({ wheelMode: readWheelMode() });
const session = new Session(editor);
void session.start();

createRoot(document.getElementById("app")!).render(
  <StrictMode>
    <App editor={editor} onRetry={() => void session.start()} />
  </StrictMode>,
);
