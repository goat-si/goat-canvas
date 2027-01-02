import { useEffect, useRef, useState } from "react";
import { useT } from "../app/locale.ts";
import { copyText } from "../interaction/clipboard.ts";
import { useOutsideChange, usePanelTells } from "../panels/outsideChange.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";

const AGENT_TOAST_MS = 4000;

export function Toasts() {
  const { editor } = useApp();
  const t = useT();
  const toasts = useEditor((state) => state.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast is-${toast.tone}`} data-testid="toast">
          <div><strong>{t(toast.text)}</strong>{toast.detail && <p>{t(toast.detail)}</p>}</div>
          {toast.action && <button type="button" className="button" onClick={() => {
            toast.action!.run();
            editor.dismiss(toast.id);
          }}>{t(toast.action.label)}</button>}
          <IconButton icon="close" label={t("Dismiss")} onClick={() => editor.dismiss(toast.id)} />
        </div>
      ))}
    </div>
  );
}

/** Tells for four seconds what an agent or another window has changed, if the layers panel is not there to tell it. */
export function AgentNotice() {
  const t = useT();
  const change = useOutsideChange();
  const panelTells = usePanelTells();
  const key = change?.key ?? null;
  const [hidden, setHidden] = useState<typeof key>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    setHidden(null);
    setPaused(false);
  }, [key]);

  useEffect(() => {
    if (!key || hidden === key || paused) return;
    const timer = setTimeout(() => setHidden(key), AGENT_TOAST_MS);
    return () => clearTimeout(timer);
  }, [key, hidden, paused]);

  if (!change || hidden === key || panelTells) return null;
  return (
    <div
      className="agent-toast"
      role="status"
      aria-live="polite"
      data-testid="agent-toast"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
    >
      <button type="button" className="agent-toast-focus" aria-label={t("Focus changed layers")} onClick={change.show}>
        <span>{change.summary}</span>
        <strong>{t("Show")}</strong>
      </button>
      <IconButton icon="close" label={t("Dismiss change notice")} className="is-small" onClick={change.dismiss} />
    </div>
  );
}

export function ConflictBar() {
  const t = useT();
  const { editor } = useApp();
  const conflicts = useEditor((state) => state.conflicts);
  const draft = useEditor((state) => state.drafts[0]);
  const status = useEditor((state) => state.status);
  const [dismissedDetail, setDismissedDetail] = useState<string | null>(null);

  useEffect(() => {
    if (status.state === "saved") setDismissedDetail(null);
  }, [status.state]);

  if (draft) return (
    <div className="conflict-bar" role="alert" data-testid="draft-conflict">
      {draft.error ? <>
        <p>{t("Text not saved.")} {draft.error}</p>
        <button type="button" className="button" onClick={() => editor.set({ dialog: { title: "Your draft", text: draft.text, note: "Copy this text before closing the window." } })}>{t("View text")}</button>
        <button type="button" className="button is-solid" onClick={() => void editor.saveDraft(draft)}>{t("Retry")}</button>
      </> : <p>{t("Saving a copy of your text…")}</p>}
    </div>
  );
  const notice = conflicts[0];
  if (notice) return (
    <div className="conflict-bar" role="alert" data-testid="conflict">
      <p><strong>{t('"{name}" has a saved conflict copy.', { name: notice.name })}</strong> {t("Restore it to compare both versions.")}</p>
      <button type="button" className="button is-solid" onClick={() => void editor.resolveConflict(notice, "restore")}>{t("Put mine next to it")}</button>
      <button type="button" className="button" onClick={() => void editor.resolveConflict(notice, "discard")}>{t("Discard copy")}</button>
    </div>
  );
  const errorKey = status.state === "error" ? (status.detail ?? "Changes are not stored") : null;
  if (!errorKey || dismissedDetail === errorKey) return null;
  const retryable = Boolean(editor.sync) && !errorKey.includes("too large to save");
  return (
    <div className="conflict-bar is-error" role="alert" data-testid="save-error-bar">
      <p><strong>{t("Not saved")}</strong> {t(errorKey)}</p>
      {retryable && <button type="button" className="button is-solid" onClick={() => void editor.sync?.flush()}>{t("Retry")}</button>}
      <IconButton icon="close" label={t("Dismiss")} className="is-small" onClick={() => setDismissedDetail(errorKey)} />
    </div>
  );
}

export function Dialog() {
  const t = useT();
  const { editor } = useApp();
  const dialog = useEditor((state) => state.dialog);
  const element = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog && !element.current?.open) element.current?.showModal();
  }, [dialog]);
  if (!dialog) return null;
  const close = () => editor.set({ dialog: null });
  return (
    <dialog ref={element} className="dialog" aria-label={t(dialog.title)} onClose={close}>
      <header><h2>{t(dialog.title)}</h2><IconButton icon="close" label="Close" onClick={close} /></header>
      <p>{t(dialog.note)}</p>
      {dialog.text !== undefined && <textarea readOnly value={dialog.text} rows={14} aria-label={t(dialog.title)} onFocus={(event) => event.currentTarget.select()} />}
      {dialog.image && <img src={dialog.image} alt={t(dialog.title)} />}
      {dialog.text !== undefined && <footer><button type="button" className="button is-solid" onClick={async () => {
        if (await copyText(dialog.text!)) {
          editor.toast("Copied");
          close();
        }
      }}>{t("Try to copy again")}</button></footer>}
    </dialog>
  );
}
