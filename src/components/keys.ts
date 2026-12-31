const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** A shortcut with the command key, written the way each platform writes it. */
export const mod = (key: string): string => (MAC ? `⌘${key}` : `Ctrl ${key}`);
export const shiftMod = (key: string): string => (MAC ? `⇧⌘${key}` : `Ctrl Shift ${key}`);
export const altMod = (key: string): string => (MAC ? `⌘⌥${key}` : `Ctrl Alt ${key}`);
