import { useEffect, useRef } from "react";
import { useT } from "../app/locale.ts";
import { copyText } from "../interaction/clipboard.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";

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

export function ConflictBar() {
  const t = useT();
  const { editor } = useApp();
  const conflicts = useEditor((state) => state.conflicts);
  const draft = useEditor((state) => state.drafts[0]);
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
  if (!notice) return null;
  return (
    <div className="conflict-bar" role="alert" data-testid="conflict">
      <p><strong>{t('"{name}" has a saved conflict copy.', { name: notice.name })}</strong> {t("Restore it to compare both versions.")}</p>
      <button type="button" className="button is-solid" onClick={() => void editor.resolveConflict(notice, "restore")}>{t("Put mine next to it")}</button>
      <button type="button" className="button" onClick={() => void editor.resolveConflict(notice, "discard")}>{t("Discard copy")}</button>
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
