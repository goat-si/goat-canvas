import { Component, type ErrorInfo, type ReactNode } from "react";
import { translate } from "../app/locale.ts";
import type { Editor } from "../state/editor.ts";

interface Props {
  readonly editor: Editor;
  readonly children: ReactNode;
}

interface State {
  readonly error: Error | null;
  readonly flushed: "flushing" | "done" | "failed";
}

/** Flush-first React error boundary: persists open text drafts and pending sync writes before showing recovery UI. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, flushed: "flushing" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, flushed: "flushing" };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    const { editor } = this.props;
    try {
      editor.openText?.store(true);
    } catch {
      // Continue attempting storage flush even if an open inline editor threw.
    }
    const flush = editor.sync?.flush();
    if (!flush) {
      this.setState({ flushed: "done" });
      return;
    }
    flush.then(
      () => this.setState({ flushed: "done" }),
      () => this.setState({ flushed: "failed" }),
    );
  }

  override render() {
    const { error, flushed } = this.state;
    if (!error) return this.props.children;
    const t = (key: string) => translate(key);
    const note = flushed === "flushing"
      ? t("Saving your latest changes…")
      : flushed === "done"
        ? t("Your latest changes were flushed to storage before stopping.")
        : t("Changes could not be flushed automatically.");
    return (
      <main className="opening" role="alert" data-testid="error-boundary">
        <div>
          <h1>{t("Something went wrong")}</h1>
          <p>{note}</p>
          {error.message && <p>{error.message}</p>}
          <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
            <button type="button" className="button is-solid" onClick={() => this.setState({ error: null, flushed: "flushing" })}>{t("Try again")}</button>
            <button type="button" className="button" onClick={() => window.location.reload()}>{t("Reload")}</button>
          </div>
        </div>
      </main>
    );
  }
}
