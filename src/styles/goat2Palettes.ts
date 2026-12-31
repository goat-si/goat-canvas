import { readPreference, readTheme, type Theme, writePreference } from "../app/preferences.ts";

type Swatches = readonly [canvas: string, surface: string, raised: string, accent: string];
interface Palette {
  readonly id: string;
  readonly name: string;
  readonly light: Swatches;
  readonly dark: Swatches;
}

// Public GOAT 2 design specification §2.1.1. Ink, chrome and overlays stay neutral in every palette.
export const GOAT2_PALETTES = [
  { id: "stock", name: "Stock", light: ["#fbfcfd", "#eff1f5", "#fdfdfe", "#115ea6"], dark: ["#16171a", "#24262c", "#2b2e35", "#83c1ff"] },
  { id: "goat-chat", name: "GOAT Chat", light: ["#fdfbfc", "#f3eef2", "#fefcfd", "#9e315c"], dark: ["#19161a", "#28242c", "#302b34", "#f3a1c5"] },
  { id: "grove", name: "Grove", light: ["#f9fcfa", "#ecf2ee", "#fcfefd", "#126847"], dark: ["#141916", "#222924", "#29322c", "#80d6a1"] },
  { id: "ocean", name: "Ocean", light: ["#f9fbfe", "#ecf1f6", "#fcfdfd", "#105e9c"], dark: ["#14181d", "#222831", "#29303b", "#84c5ff"] },
  { id: "ember", name: "Ember", light: ["#fdfbf9", "#f4efeb", "#fefdfc", "#99421c"], dark: ["#1b1614", "#2b2521", "#342d28", "#f8b08a"] },
  { id: "iris", name: "Iris", light: ["#fbfafe", "#f0eef7", "#fdfcff", "#6242a6"], dark: ["#18161e", "#272431", "#302c3a", "#c1afff"] },
] as const satisfies readonly Palette[];

export type PaletteId = (typeof GOAT2_PALETTES)[number]["id"];

function paletteOf(value: unknown) {
  if (typeof value !== "string") return;
  const id = value.toLowerCase().replace(/[-_ ]/g, "");
  return GOAT2_PALETTES.find((option) => option.id.replace("-", "") === id);
}

export function choosePalette(id: string) {
  const palette = paletteOf(id);
  if (!palette) return;
  writePreference("palette", palette.id);
  document.documentElement.dataset.goatPalette = palette.id;
}

/** Host updates last for this visit. Only an explicit choice is stored for standalone use. */
export function syncAppearance(onChange: (theme: Theme, palette: PaletteId) => void, onUnavailable: () => void): () => void {
  const root = document.documentElement;
  let current: (typeof GOAT2_PALETTES)[number] | undefined;
  const apply = (palette: (typeof GOAT2_PALETTES)[number], theme = readTheme()) => {
    if (root.dataset.goatPalette !== palette.id) root.dataset.goatPalette = palette.id;
    if (current !== palette) {
      current = palette;
      ["--canvas", "--well", "--raised", "--select"].forEach((token, index) => {
        root.style.setProperty(token, `light-dark(${palette.light[index]}, ${palette.dark[index]})`);
      });
    }
    if (theme !== readTheme()) {
      if (theme === "system") delete root.dataset.theme;
      else root.dataset.theme = theme;
    }
    onChange(theme, palette.id);
  };
  const initial = paletteOf(root.dataset.goatPalette) ?? paletteOf(readPreference("palette")) ?? GOAT2_PALETTES[0];
  apply(initial);
  const receive = (data: unknown) => {
    if (!data || typeof data !== "object") return;
    const { palette, mode, theme } = data as Record<string, unknown>;
    const choice = paletteOf(palette);
    const scheme = mode ?? theme;
    const valid = scheme === "dark" || scheme === "light" || scheme === "system";
    if (choice || valid) apply(choice ?? current ?? initial, valid ? scheme : readTheme());
  };
  const message = (event: MessageEvent) => {
    if (window.parent === window || event.source !== window.parent) return;
    if (event.data?.type === "goat.theme" || event.data?.type === "goat:theme") {
      receive(typeof event.data.theme === "object" ? event.data.theme : event.data);
    }
  };
  const observer = new MutationObserver(() => {
    const attribute = root.dataset.goatPalette;
    if (attribute === current?.id) return;
    const fallback = attribute === undefined ? paletteOf(readPreference("palette")) ?? GOAT2_PALETTES[0] : current;
    apply(paletteOf(attribute) ?? fallback ?? initial);
  });
  observer.observe(root, { attributes: true, attributeFilter: ["data-goat-palette"] });
  window.addEventListener("message", message);
  let unsubscribe: (() => void) | undefined;
  try {
    const bridge = window.goat?.theme;
    receive(bridge);
    unsubscribe = bridge?.onChange?.(receive);
  } catch {
    onUnavailable();
  }
  return () => {
    observer.disconnect();
    window.removeEventListener("message", message);
    unsubscribe?.();
  };
}
