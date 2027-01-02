export interface WorkingMark {
  readonly id: string;
  readonly label?: string;
  /** When it goes out by itself, so that an agent that stopped leaves nothing behind. */
  readonly until: number;
}

export const WORKING_MS = 30_000;
export const MAX_WORKING_MS = 60_000;
const MAX_MARKS = 24;

/** Where agents are at work. It is shown, never stored. */
export class WorkingMarks {
  onChange: () => void = () => {};
  private readonly marks = new Map<string, WorkingMark>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Marks without a label keep the one that is there, so that an edit does not wipe out what the agent said it is doing. */
  mark(ids: readonly string[], label?: string, ms = WORKING_MS): readonly WorkingMark[] {
    const until = Date.now() + Math.min(MAX_WORKING_MS, Math.max(1000, ms));
    for (const id of ids) {
      const old = this.marks.get(id);
      this.marks.delete(id);
      const words = label ?? old?.label;
      this.marks.set(id, { id, until: label === undefined ? Math.max(until, old?.until ?? 0) : until, ...(words ? { label: words } : {}) });
    }
    for (const id of [...this.marks.keys()].slice(0, Math.max(0, this.marks.size - MAX_MARKS))) this.marks.delete(id);
    return this.changed();
  }

  clear(ids?: readonly string[]): readonly WorkingMark[] {
    if (ids) for (const id of ids) this.marks.delete(id);
    else this.marks.clear();
    return this.changed();
  }

  active(): readonly WorkingMark[] {
    return [...this.marks.values()];
  }

  private changed(): readonly WorkingMark[] {
    clearTimeout(this.timer);
    const next = Math.min(...this.active().map((mark) => mark.until));
    if (Number.isFinite(next)) {
      this.timer = setTimeout(() => {
        const now = Date.now();
        for (const mark of this.active()) if (mark.until <= now) this.marks.delete(mark.id);
        this.changed();
      }, Math.max(0, next - Date.now()));
    }
    this.onChange();
    return this.active();
  }
}
