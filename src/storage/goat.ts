import { type CanvasStorage, conflictCopyKeyOf, conflictError, errorCode, type WriteOptions } from "./types.ts";

const KIB = 1024;

interface GoatBridgeWriteOptions {
  readonly expectedRev?: number;
  readonly keepConflict?: boolean;
}

interface GoatBridgeStorage {
  get(key: string): Promise<string | null>;
  getWithRev?(key: string): Promise<{ value: string; rev: number } | null>;
  set(key: string, value: string, options?: GoatBridgeWriteOptions): Promise<{ rev: number } | null | undefined>;
  delete(key: string, options?: { expectedRev?: number }): Promise<boolean>;
  keys(prefix?: string): Promise<string[]>;
  onChange?(callback: (event: GoatStorageChange) => void): () => void;
}

function normalizeError(error: unknown): never {
  if (errorCode(error) === "conflict") {
    const conflictKey = conflictCopyKeyOf(error);
    const err = conflictError();
    if (conflictKey) Object.assign(err, { conflictKey });
    throw err;
  }
  throw error;
}

function buildSetOptions(optimistic: boolean, options?: WriteOptions): GoatBridgeWriteOptions | undefined {
  if (!optimistic || !options || options.expectedRev === undefined) return undefined;
  return {
    expectedRev: options.expectedRev,
    keepConflict: options.keepConflict ?? true,
  };
}

/** The storage a GOAT host gives an app frame. A host without `getWithRev` gets last-write-wins, because it ignores `expectedRev`. */
export function goatStorage(bridge: GoatStorage): CanvasStorage {
  const host = bridge as GoatBridgeStorage;
  const optimistic = typeof host.getWithRev === "function";
  return {
    kind: "goat",
    optimistic,
    maxValueBytes: 256 * KIB,
    // The host takes 240 a minute from all windows of the app, so two of them fit.
    writesPerMinute: 110,
    sharedWritesPerMinute: 240,
    saveDelayMs: 900,
    async getWithRev(key) {
      if (host.getWithRev) return (await host.getWithRev(key)) ?? null;
      const value = await host.get(key);
      return value === null || value === undefined ? null : { value, rev: 0 };
    },
    async set(key, value, options) {
      try {
        const result = await host.set(key, value, buildSetOptions(optimistic, options));
        return { rev: typeof result?.rev === "number" ? result.rev : 0 };
      } catch (error) {
        normalizeError(error);
      }
    },
    async delete(key, options) {
      try {
        const deleteOptions = optimistic && options?.expectedRev !== undefined ? { expectedRev: options.expectedRev } : undefined;
        return (await host.delete(key, deleteOptions)) === true;
      } catch (error) {
        normalizeError(error);
      }
    },
    async keys(prefix) {
      return (await host.keys(prefix)).filter((key) => key.startsWith(prefix));
    },
    onChange: (callback) => host.onChange?.(callback) ?? (() => {}),
    close: () => {},
  };
}
