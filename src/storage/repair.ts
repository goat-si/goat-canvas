import { type HistoryEntry, replay } from "../core/history.ts";
import { parseIndex, parseLayer, parsePlace, serializeIndex } from "../core/records.ts";
import { sameList, subtreeIds } from "../core/tree.ts";
import type { CanvasDoc, CanvasPage, LayerNode } from "../core/types.ts";
import { changedFields } from "../core/versions.ts";
import type { TokenMap } from "../core/tokens.ts";

/** The steps of a change for the record of its turn, as ASCII, so that a long text can be cut anywhere. */
export function packSteps(steps: readonly HistoryEntry[]): string {
  const list = (pages: readonly CanvasPage[] = [], tokens?: TokenMap) => serializeIndex({ name: "", pages, tokens, deletedFrames: [] });
  const items = steps.map(({ label, nodes, frames, pages, tokens }) => ({
    label, nodes: [...nodes.values()], frames: [...frames.values()],
    ...(pages ? { pages: pages.map((side) => list(side)) } : {}), ...(tokens ? { tokens: tokens.map((side) => list([NO_PAGE], side)) } : {}),
  }));
  return JSON.stringify(items).replace(/[\u007f-\uffff]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}
const NO_PAGE: CanvasPage = { id: "none", name: "", frameIds: [] };

/** Reads the steps again. Like everything that was stored they pass the sanitizer. What cannot be read is left out. */
export function unpackSteps(text: string): HistoryEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const array = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
  const pairs = <T extends { readonly id: string }>(value: unknown, read: (item: unknown) => T | null) => new Map(array(value).flatMap((item) => {
    const [before, after] = [0, 1].map((side) => read(array(item)[side]) ?? undefined);
    const id = (before ?? after)?.id;
    return id ? [[id, [before, after]] as const] : [];
  }));
  const lists = (value: unknown) => {
    const [before, after] = [0, 1].map((side) => parseIndex(String(array(value)[side])));
    return before && after ? ([before, after] as const) : null;
  };
  return array(raw).flatMap((item): HistoryEntry[] => {
    if (typeof item !== "object" || item === null) return [];
    const { label, nodes, frames, pages, tokens } = item as Record<string, unknown>;
    const [list, names] = [lists(pages), lists(tokens)];
    return [{
      label: typeof label === "string" ? label : "", nodes: pairs(nodes, parseLayer), frames: pairs(frames, parsePlace),
      pages: list && [list[0].pages, list[1].pages], tokens: names && [names[0].tokens, names[1].tokens],
    }];
  });
}

/** Whether all of the step is in the document. What others have changed on top of it does not count against that. */
function isWhole(doc: CanvasDoc, step: HistoryEntry): boolean {
  const again = replay(doc, step, "forward");
  const common = (list: readonly string[], other: readonly string[]) => list.filter((id) => other.includes(id));
  return again.doc !== null && again.changed.length === 0 && again.doc.nodes === doc.nodes && again.doc.frames === doc.frames &&
    (step.pages?.[1] ?? []).every((page) => {
      const now = doc.pages.find(({ id }) => id === page.id)?.frameIds ?? [];
      return sameList(common(page.frameIds, now), common(now, page.frameIds));
    });
}

/** The step without the new layers in which someone else has worked since. They stay, with everything that belongs to them. */
function withoutUsed(doc: CanvasDoc, step: HistoryEntry): HistoryEntry {
  const isNew = (id: string | null | undefined) => id != null && step.nodes.has(id) && !step.nodes.get(id)![0];
  const edited = (now: LayerNode, made: LayerNode) => now.parentId !== made.parentId || changedFields(made, now).some((field) => field !== "children");
  const kept = new Set<string>();
  for (const [id, [before, after]] of step.nodes) {
    if (before || !after || isNew(after.parentId) || !doc.nodes[id]) continue;
    const inside = subtreeIds(doc.nodes, id);
    if (inside.some((layer) => !isNew(layer) || edited(doc.nodes[layer]!, step.nodes.get(layer)![1]!))) for (const layer of inside) kept.add(layer);
  }
  if (kept.size === 0) return step;
  const rest = <T,>(items: ReadonlyMap<string, T>) => new Map([...items].filter(([id]) => !kept.has(id)));
  return { ...step, nodes: rest(step.nodes), frames: rest(step.frames) };
}

/** The step without what belongs to artboards that were never written. Someone else can have done the same there since, and that stays. */
function onlyWritten(doc: CanvasDoc, step: HistoryEntry, wasWritten: (frameId: string) => boolean): HistoryEntry {
  const homeOf = (id: string, side: 0 | 1) => {
    const layer = (at: string) => (step.nodes.has(at) ? step.nodes.get(at)![side] : doc.nodes[at]);
    let node = layer(id);
    for (let depth = 0; node?.parentId && depth < 1000; depth += 1) node = layer(node.parentId);
    return node?.parentId === null ? node.id : null;
  };
  const counts = (id: string) => ([0, 1] as const).some((side) => {
    const home = homeOf(id, side);
    return home !== null && wasWritten(home);
  });
  return { ...step, nodes: new Map([...step.nodes].filter(([id]) => counts(id))), frames: new Map([...step.frames].filter(([id]) => wasWritten(id))) };
}

/**
 * The document without a change whose holder is gone, if only a part of the change is there. If all of it is there, it stays,
 * because then only the last answer is missing. What others have done since stays in any case.
 */
export function withoutHalf(doc: CanvasDoc, steps: readonly HistoryEntry[], wasWritten: (frameId: string) => boolean): { readonly doc: CanvasDoc; readonly changed: readonly string[] } {
  const last = steps.at(-1);
  if (!last || isWhole(doc, last)) return { doc, changed: [] };
  const changed = new Set<string>();
  let next = doc;
  for (const step of [...steps].reverse()) {
    const back = replay(next, withoutUsed(next, onlyWritten(doc, step, wasWritten)), "back");
    if (!back.doc) continue;
    next = back.doc;
    for (const id of back.changed) changed.add(id);
  }
  return { doc: next, changed: [...changed].filter((id) => next.nodes[id]) };
}

