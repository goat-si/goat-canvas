import type { Span } from "../core/clash.ts";
import type { HistoryEntry } from "../core/history.ts";
import type { CanvasDoc } from "../core/types.ts";

/** A change for a caller who waits until it is stored. */
export interface Change<T> {
  /** The answer once the change is stored. */
  readonly value: T;
  readonly label: string;
  /** The document with the change in it. The one that was handed in says that nothing has to be changed. */
  readonly doc: CanvasDoc;
  /** Records the answer relies on, and IDs the change claims for new layers. They are looked at again after writing. */
  readonly keys: readonly string[];
  readonly ids: readonly string[];
  /** Artboards whose revision the caller has named. A newer version of one of them is always a conflict. */
  readonly fixed: readonly string[];
  /** Why the change must not stand, because the person went on editing. `span` is the screen at the start and now. */
  objection(span: Span): Error | null;
  /** Called once the change is stored. Without `doc` the document on screen holds it already. */
  publish(doc: CanvasDoc | null, step: HistoryEntry | null): void;
}

/** How far a call has come, for the moment when its time is up. */
export interface Call {
  /** False once the caller has been answered. Nothing new is started then. */
  open: boolean;
  /** True from the first write until it is certain that none of them is left in the storage. */
  sent: boolean;
  /** How often someone else was faster. */
  losses: number;
}

/**
 * `busy` and `refused`: nothing was stored. `contended`: others were faster each time, nothing was stored. `partly`: some of
 * the keys are stored and could not be taken back. `overtaken`: someone else has changed what the caller relied on, or what was
 * stored first, and nothing of the change is left. `unconfirmed`: nobody knows yet.
 */
export type StoreProblem = "busy" | "refused" | "contended" | "partly" | "overtaken" | "unconfirmed";

export class StoreError extends Error {
  readonly problem: StoreProblem;
  /** The error code of the storage, if there was one. */
  readonly code: string | undefined;
  readonly keys: readonly string[];
  /** Stored revisions of artboards whose newer version is not on screen yet. */
  readonly revs: Readonly<Record<string, number | null>>;
  constructor(problem: StoreProblem, code?: string, keys: readonly string[] = [], revs: StoreError["revs"] = {}) {
    super(code ? `${problem}: ${code}` : problem);
    this.name = "StoreError";
    this.problem = problem;
    this.code = code;
    this.keys = keys;
    this.revs = revs;
  }
}

/** Carries an error of the caller's own through the storage code. */
export class Rejected extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("rejected");
    this.reason = reason;
  }
}

/** GOAT gives an app tool 15 seconds. The answer needs time to travel, and a person's window can be slow. */
export const ANSWER_MS = 10_000;
/** How often someone else may be faster before the change is given up. */
export const ATTEMPTS = 8;
/** How often one write without a clear answer is sent. */
export const SENDS = 3;
/** Answers that say for certain that nothing was written. */
export const REFUSALS: ReadonlySet<string> = new Set(["value_too_large", "quota_exceeded", "disk_space_low", "rate_limited"]);
