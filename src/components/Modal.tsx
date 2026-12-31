import { isImeKey } from "../interaction/ime.ts";
import { type ReactNode, useEffect, useRef } from "react";

const HELD = ["keydown", "copy", "cut", "paste"] as const;
const hold = (event: Event) => event.stopPropagation();

/**
 * A dialog over the whole app. While it is open, keys and the clipboard belong to it: the canvas listens further out, on
 * the document and the window, so events are stopped at the root element, also when nothing in the dialog has the focus.
 */
export function Modal({ label, className, onClose, children }: { label: string; className: string; onClose: () => void; children: ReactNode }) {
  const element = useRef<HTMLDialogElement>(null);
  const converting = useRef(false);
  useEffect(() => {
    const dialog = element.current!;
    const before = document.activeElement;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    for (const type of HELD) document.documentElement.addEventListener(type, hold);
    return () => {
      for (const type of HELD) document.documentElement.removeEventListener(type, hold);
      dialog.close();
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={element} className={`dialog ${className}`} aria-label={label}
      onKeyDownCapture={(event) => {
        converting.current = event.key === "Escape" && isImeKey(event.nativeEvent);
      }}
      onCancel={(event) => {
        if (converting.current) event.preventDefault();
        converting.current = false;
      }}
      onClose={(event) => event.target === event.currentTarget && !event.currentTarget.open && onClose()}
      onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
