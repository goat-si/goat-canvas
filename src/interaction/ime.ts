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

/**
 * Resolves a shortcut key while keeping non-QWERTY Latin layouts intact and
 * falling back to physical `event.code` when a non-Latin IME (such as Hangul) is active.
 */
export function shortcutKey(event: KeyboardEvent): string {
  const key = event.key.toLowerCase();
  if (/^[a-z0-9=+\-]$/.test(key)) return key;
  if (event.code === "NumpadAdd") return "=";
  if (event.code === "NumpadSubtract") return "-";
  if (event.code === "Numpad0") return "0";
  // Fall back to physical event.code ONLY for non-Latin letter keys (e.g. Hangul) or IME placeholders,
  // never for Latin letters (including accented layouts like Bépo) or ASCII punctuation (Dvorak/AZERTY).
  const nonLatin = (/\p{L}/u.test(event.key) && !/\p{Script=Latin}/u.test(event.key)) || event.key === "Process" || event.key === "Unidentified";
  if (!nonLatin) return key;
  if (/^Key([A-Z])$/.test(event.code)) return event.code.slice(3).toLowerCase();
  if (/^Digit(\d)$/.test(event.code)) return event.code.slice(5);
  return key;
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
