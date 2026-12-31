/** The bridge a GOAT app frame gets (docs/M0-CONTRACTS.md, contract 2). Every part is optional, because older hosts lack some. */
interface GoatStorageChange {
  readonly key: string;
  readonly rev: number;
  readonly op: "set" | "delete";
  readonly source: string;
}
interface GoatStorage {
  get(key: string): Promise<string | null>;
  getWithRev?(key: string): Promise<{ value: string; rev: number } | null>;
  set(key: string, value: string, options?: { expectedRev?: number }): Promise<{ rev: number } | null | undefined>;
  delete(key: string, options?: { expectedRev?: number }): Promise<boolean>;
  keys(prefix?: string): Promise<string[]>;
  onChange?(callback: (event: GoatStorageChange) => void): () => void;
}
interface GoatComposerChip {
  readonly appId: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
  readonly summary?: string;
  readonly meta?: Record<string, unknown>;
}
interface GoatTheme {
  readonly palette?: string;
  readonly mode?: "light" | "dark" | "system";
  readonly onChange?: (callback: (theme: GoatTheme) => void) => () => void;
}
interface GoatBridge {
  readonly theme?: GoatTheme;
  readonly storage?: GoatStorage;
  readonly composer?: { attachChip(chip: GoatComposerChip): Promise<void> };
  readonly tools?: { handle(name: string, fn: (args: unknown) => unknown | Promise<unknown>): () => void };
}
interface Window {
  goat?: GoatBridge;
}
