export interface StorageChange {
  readonly key: string;
  readonly rev: number;
  readonly op: "set" | "delete";
  readonly source: string;
}

export interface StoredValue {
  readonly value: string;
  readonly rev: number;
}

export interface WriteOptions {
  /** The revision this write is based on. 0 means that the key must not exist yet. */
  readonly expectedRev?: number;
}

export interface CanvasStorage {
  readonly kind: "goat" | "indexeddb" | "memory";
  /** False when the host ignores `expectedRev`, so the last write wins. */
  readonly optimistic: boolean;
  readonly maxValueBytes: number;
  readonly writesPerMinute: number;
  readonly saveDelayMs: number;
  getWithRev(key: string): Promise<StoredValue | null>;
  /** Rejects with `Error("conflict")` and writes nothing when `expectedRev` is not the current revision. */
  set(key: string, value: string, options?: WriteOptions): Promise<{ readonly rev: number }>;
  delete(key: string, options?: WriteOptions): Promise<boolean>;
  keys(prefix: string): Promise<string[]>;
  onChange(callback: (event: StorageChange) => void): () => void;
  close(): void;
}

export const conflictError = () => new Error("conflict");

export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (typeof code === "string" && code) return code;
    if (typeof message === "string" && message) return message;
  }
  return "storage_failed";
}
