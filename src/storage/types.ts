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
  /** Ask the host to automatically save the losing payload under `conflict/<key>/<ms>` on conflict (HTTP 409). */
  readonly keepConflict?: boolean;
}

export interface CanvasStorage {
  readonly kind: "goat" | "indexeddb" | "memory";
  /** False when the host ignores `expectedRev`, so the last write wins. */
  readonly optimistic: boolean;
  readonly maxValueBytes: number;
  /** How many writes this window allows itself. */
  readonly writesPerMinute: number;
  /** How many writes the host takes from all windows together. Missing if there is no such limit. */
  readonly sharedWritesPerMinute?: number;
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

const VALID_CONFLICT_KEY = /^conflict\/[^\u0000-\u001f\\]+\/\d+$/;

export function conflictCopyKeyOf(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    const candidate = (error as { conflictKey?: unknown; copyKey?: unknown }).conflictKey
      ?? (error as { conflictKey?: unknown; copyKey?: unknown }).copyKey;
    if (typeof candidate === "string" && VALID_CONFLICT_KEY.test(candidate) && !candidate.includes("..")) {
      return candidate;
    }
  }
  return null;
}

export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { code, status, message } = error as { code?: unknown; status?: unknown; message?: unknown };
    if (status === 409 || code === "HTTP_409" || code === "conflict") return "conflict";
    if (typeof code === "string" && code) return code;
    if (typeof message === "string" && message) {
      if (/\b409\b/.test(message) && /conflict/i.test(message)) return "conflict";
      return message;
    }
  }
  return "storage_failed";
}
