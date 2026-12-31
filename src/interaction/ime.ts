// A composition can straddle a key whose isComposing is false. Some IMEs also send
// 229 on the final key after compositionend. Never cancel the IME's own default action.
const composing = new WeakSet<EventTarget>();

function targetOf(event: Event) {
  // The window sees an artboard host for a key typed inside its shadow tree.
  return event.composedPath()[0] ?? event.target;
}

export function isImeKey(event: KeyboardEvent): boolean {
  const target = targetOf(event);
  return event.isComposing || event.keyCode === 229 || (target !== null && composing.has(target));
}

export function trackComposition(root: Document): () => void {
  const start = (event: Event) => {
    const target = targetOf(event);
    if (target) composing.add(target);
  };
  const end = (event: Event) => {
    const target = targetOf(event);
    if (target) composing.delete(target);
  };
  root.addEventListener("compositionstart", start, true);
  root.addEventListener("compositionend", end, true);
  root.addEventListener("focusout", end, true);
  return () => {
    root.removeEventListener("compositionstart", start, true);
    root.removeEventListener("compositionend", end, true);
    root.removeEventListener("focusout", end, true);
  };
}
