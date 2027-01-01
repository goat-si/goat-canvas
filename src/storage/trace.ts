import { diffDocs, type HistoryEntry } from "../core/history.ts";
import { createDoc } from "../core/pages.ts";
import { COMMENT_PREFIX, type FrameRecord, INDEX_KEY, parseComment, parseFrame, parseIndex } from "../core/records.ts";
import { sameList } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import { changedFields, read, same } from "../core/versions.ts";

/** One record that a call has written, and what was there before. null stands for no record. */
export interface Sent {
  readonly was: string | null;
  readonly value: string | null;
}
/** What is left of a change in a record that others can have changed since. */
export interface Trace {
  /** Whether any part of it is there. */
  readonly some: boolean;
  /** Whether all of it is there. */
  readonly all: boolean;
}

const common = (list: readonly string[], other: readonly string[]) => list.filter((id) => other.includes(id));
/** Whether `list` has the order of `next`, if that differs from the order of `was`. null if it does not. */
function hasOrder(was: readonly string[], next: readonly string[], list: readonly string[]): boolean | null {
  const [before, after] = [common(was, next), common(next, was)];
  return sameList(before, after) ? null : sameList(common(after, list), common(list, after));
}

function inFrame(was: FrameRecord, next: FrameRecord, now: FrameRecord): boolean[] {
  const found: boolean[] = (["pageId", "x", "y", "width", "height"] as const).flatMap((key) => (was.frame[key] === next.frame[key] ? [] : [now.frame[key] === next.frame[key]]));
  for (const id of new Set([...Object.keys(was.nodes), ...Object.keys(next.nodes)])) {
    const [a, b, c] = [was.nodes[id], next.nodes[id], now.nodes[id]];
    if (!a || !b) {
      found.push(Boolean(b) === Boolean(c));
      continue;
    }
    if (a.parentId !== b.parentId) found.push(c?.parentId === b.parentId);
    const order = hasOrder(a.children, b.children, c?.children ?? []);
    if (order !== null) found.push(Boolean(c) && order);
    // What an instance takes over from its master follows the master. It is not a part of its own.
    const own = (node: LayerNode, field: string) => !(node.instanceOf || node.sourceId) || field.startsWith("overrides.") || Boolean(node.overrides?.includes(field));
    for (const field of changedFields(a, b)) if (field !== "children" && (own(a, field) || own(b, field))) found.push(c !== undefined && same(read(c, field), read(b, field)));
  }
  return found;
}

/** The artboards of a page list in the order in which they are shown, if all of `all` exist. An artboard that no page names comes last. */
function shownOrder(list: string | null, all: readonly string[]): string[] {
  const named = common(parseIndex(list ?? "")?.pages.flatMap((page) => page.frameIds) ?? [], all);
  return [...named, ...all.filter((id) => !named.includes(id))];
}

/** Looks for the change from `was` to `value` in `now`, the record as it is stored at present. */
export function traceOf(key: string, { was, value }: Sent, now: string | null): Trace {
  if (now === value) return { some: true, all: true };
  if (now === was) return { some: false, all: false };
  if (was === null || value === null || now === null) return { some: (value === null) === (now === null), all: (value === null) === (now === null) };
  let found: boolean[] = [];
  if (key === INDEX_KEY) {
    const [a, b, c] = [parseIndex(was), parseIndex(value), parseIndex(now)];
    if (a && b && c) {
      for (const page of b.pages) {
        const [before, after] = [a, c].map(({ pages }) => pages.find(({ id }) => id === page.id));
        if (!before) found.push(Boolean(after));
        else if (before.name !== page.name) found.push(after?.name === page.name);
      }
      const names = new Set([...Object.keys(a.tokens ?? {}), ...Object.keys(b.tokens ?? {})]);
      for (const name of names) if (a.tokens?.[name] !== b.tokens?.[name]) found.push(c.tokens?.[name] === b.tokens?.[name]);
      // Which artboards there are is decided by their own records. Only their order is a matter of the list.
      const all = a.pages.flatMap((page) => page.frameIds);
      const order = hasOrder(all, shownOrder(value, all), shownOrder(now, all));
      if (order !== null) found.push(order);
    }
  } else if (key.startsWith(COMMENT_PREFIX)) {
    const [a, b, c] = [parseComment(was), parseComment(value), parseComment(now)];
    if (a && b && c) {
      for (const { id } of b.messages) if (!a.messages.some((item) => item.id === id)) found.push(c.messages.some((item) => item.id === id));
      if (a.resolved !== b.resolved) found.push(c.resolved === b.resolved);
    }
  } else {
    const [a, b, c] = [parseFrame(was), parseFrame(value), parseFrame(now)];
    if (a && b && c) found = inFrame(a, b, c);
  }
  return { some: found.includes(true), all: !found.includes(false) };
}

/** The undo step for the artboards among `sent`, for a change that arrives after nobody knew what had become of it. */
export function stepOf(sent: ReadonlyMap<string, Sent>, label: string): HistoryEntry | null {
  const docOf = (side: keyof Sent): CanvasDoc => {
    const records = [...sent].flatMap(([key, item]) => (key === INDEX_KEY || key.startsWith(COMMENT_PREFIX) || item[side] === null ? [] : parseFrame(item[side]) ?? []));
    return { ...EMPTY, frames: Object.fromEntries(records.map(({ frame }) => [frame.id, frame])), nodes: Object.assign({}, ...records.map(({ nodes }) => nodes)) };
  };
  return diffDocs(docOf("was"), docOf("value"), label);
}
const EMPTY = createDoc();

