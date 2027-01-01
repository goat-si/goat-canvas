import { Component, type ErrorInfo, type ReactNode } from "react";
import { translate } from "../app/locale.ts";
import { type Editor, saveStatusOf } from "../state/editor.ts";

interface Props {
  readonly editor: Editor;
  readonly children: ReactNode;
}

interface State {
  readonly error: Error | null;
  readonly flushed: "flushing" | "done" | "failed" | "no-storage";
  readonly flushDetail?: string;
}

/** Flush-first React error boundary: persists open text drafts and pending sync writes before showing recovery UI. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, flushed: "flushing" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, flushed: "flushing", flushDetail: undefined };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    const { editor } = this.props;
    let storeThrew = false;
    try {
      editor.openText?.store(true);
    } catch {
      storeThrew = true;
    }
    const sync = editor.sync;
    if (!sync || editor.state.storage?.kind === "memory") {
      this.setState({ flushed: "no-storage" });
      return;
    }
    sync.flush().then(
      () => {
        const status = saveStatusOf(editor.state);
        const ok = !storeThrew && status.state === "saved" && editor.state.drafts.length === 0;
        this.setState({
          flushed: ok ? "done" : "failed",
          flushDetail: ok ? undefined : status.detail,
        });
      },
      () => this.setState({ flushed: "failed" }),
    );
  }

  override render() {
    const { error, flushed, flushDetail } = this.state;
    if (!error) return this.props.children;
    const t = (key: string) => translate(key);
    const note = flushed === "flushing"
      ? t("Saving your latest changes…")
      : flushed === "done"
        ? t("Your latest changes were flushed to storage before stopping.")
        : flushed === "no-storage"
          ? t("No storage is connected to save changes.")
          : t("Changes could not be flushed automatically.");
    return (
      <main className="opening" role="alert" data-testid="error-boundary" data-flush-state={flushed}>
        <div>
          <h1>{t("Something went wrong")}</h1>
          <p>{note}{flushDetail ? ` (${t(flushDetail)})` : ""}</p>
          {error.message && <p>{error.message}</p>}
          <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
            <button type="button" className="button is-solid" onClick={() => this.setState({ error: null, flushed: "flushing", flushDetail: undefined })}>{t("Try again")}</button>
            <button type="button" className="button" onClick={() => window.location.reload()}>{t("Reload")}</button>
          </div>
        </div>
      </main>
    );
  }
}
