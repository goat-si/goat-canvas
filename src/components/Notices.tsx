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
          <div><strong>{toast.text}</strong>{toast.detail && <p>{toast.detail}</p>}</div>
          {toast.action && <button type="button" className="button" onClick={() => {
            toast.action!.run();
            editor.dismiss(toast.id);
          }}>{toast.action.label}</button>}
          <IconButton icon="close" label={t("Dismiss")} onClick={() => editor.dismiss(toast.id)} />
        </div>
      ))}
    </div>
  );
}

export function ConflictBar() {
  const { editor } = useApp();
  const conflicts = useEditor((state) => state.conflicts);
  const draft = useEditor((state) => state.drafts[0]);
  if (draft) return (
    <div className="conflict-bar" role="alert" data-testid="draft-conflict">
      {draft.error ? <>
        <p>Text not saved. {draft.error}</p>
        <button type="button" className="button" onClick={() => editor.set({ dialog: { title: "Your draft", text: draft.text, note: "Copy this text before closing the window." } })}>View text</button>
        <button type="button" className="button is-solid" onClick={() => void editor.saveDraft(draft)}>Retry</button>
      </> : <p>Saving a copy of your text…</p>}
    </div>
  );
  const notice = conflicts[0];
  if (!notice) return null;
  return (
    <div className="conflict-bar" role="alert" data-testid="conflict">
      <p><strong>"{notice.name}" has a saved conflict copy.</strong> Restore it to compare both versions.</p>
      <button type="button" className="button is-solid" onClick={() => void editor.resolveConflict(notice, "restore")}>Put mine next to it</button>
      <button type="button" className="button" onClick={() => void editor.resolveConflict(notice, "discard")}>Discard copy</button>
    </div>
  );
}

export function Dialog() {
  const { editor } = useApp();
  const dialog = useEditor((state) => state.dialog);
  const element = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog && !element.current?.open) element.current?.showModal();
  }, [dialog]);
  if (!dialog) return null;
  const close = () => editor.set({ dialog: null });
  return (
    <dialog ref={element} className="dialog" aria-label={dialog.title} onClose={close}>
      <header><h2>{dialog.title}</h2><IconButton icon="close" label="Close" onClick={close} /></header>
      <p>{dialog.note}</p>
      {dialog.text !== undefined && <textarea readOnly value={dialog.text} rows={14} aria-label={dialog.title} onFocus={(event) => event.currentTarget.select()} />}
      {dialog.image && <img src={dialog.image} alt={dialog.title} />}
      {dialog.text !== undefined && <footer><button type="button" className="button is-solid" onClick={async () => {
        if (await copyText(dialog.text!)) {
          editor.toast("Copied");
          close();
        }
      }}>Try to copy again</button></footer>}
    </dialog>
  );
}
