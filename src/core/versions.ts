import { createId } from "./ids.ts";
import { sameList } from "./tree.ts";
import type { LayerNode } from "./types.ts";

/**
 * A layer notes the edits of each of its fields in `edits`, under names such as `text` or `styles.color`: how many there were,
 * and up to which one each author is included, the last author first, as in `7.k2f9-7.x81b-3`. When two stored versions of a
 * layer meet, each field comes from the version that edited it more often. Everyone who has read the same two versions gets
 * the same layer, whatever came first. The authors tell whether one version was made with knowledge of the other: it was, if
 * it includes the other's author up to that edit.
 */
type FieldValue = string | boolean | readonly string[] | undefined;

const PLAIN = ["name", "text", "children", "component", "instanceOf", "sourceId", "linkToArtboardId", "transition"] as const;
export const isOverride = (field: unknown): field is string => typeof field === "string" &&
  /^(name|text|hidden|locked|linkToArtboardId|transition|(styles|attrs)\.[a-zA-Z-][\w-]{0,59})$/.test(field);

export function withOverrides(node: LayerNode, fields: Iterable<string>): LayerNode {
  const { overrides: _old, ...rest } = node;
  const overrides = [...new Set(fields)].sort();
  return overrides.length ? { ...rest, overrides } : rest;
}

export function read(node: LayerNode, field: string): FieldValue {
  if (field === "hidden" || field === "locked") return node[field] === true ? true : undefined;
  if (field.startsWith("overrides.")) return node.overrides?.includes(field.slice(10)) || undefined;
  for (const key of PLAIN) if (field === key) return node[key];
  if (field.startsWith("styles.")) return own(node.styles, field.slice(7));
  return field.startsWith("attrs.") ? own(node.attrs, field.slice(6)) : undefined;
}
const own = (map: Readonly<Record<string, string>>, key: string) => (Object.hasOwn(map, key) ? map[key] : undefined);
export const same = (a: FieldValue, b: FieldValue) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => item === b[i]));

export function write(node: LayerNode, field: string, value: FieldValue): LayerNode {
  if (field.startsWith("overrides.")) {
    const fields = new Set(node.overrides);
    if (value) fields.add(field.slice(10));
    else fields.delete(field.slice(10));
    return withOverrides(node, fields);
  }
  const [group, key] = field.startsWith("styles.") ? (["styles", field.slice(7)] as const) : field.startsWith("attrs.") ? (["attrs", field.slice(6)] as const) : [null, field];
  const target: Record<string, unknown> = { ...(group ? node[group] : node) };
  if (value === undefined) delete target[key];
  else target[key] = value;
  return (group ? { ...node, [group]: target } : target) as unknown as LayerNode;
}

/** Authors that a field remembers. One tab is one author, so this is far more than who edits a field at the same time. */
const AUTHORS = 8;
interface Version {
  readonly count: number;
  readonly authors: readonly { readonly name: string; readonly upTo: number }[];
}
const NONE: Version = { count: 0, authors: [] };
function version(node: LayerNode, field: string): Version {
  const text = node.edits && Object.hasOwn(node.edits, field) ? node.edits[field]! : null;
  if (text === null) return NONE;
  const [count, ...authors] = text.split(".");
  return { count: Number(count), authors: authors.map((item) => ({ name: item.slice(0, item.indexOf("-")), upTo: Number(item.slice(item.indexOf("-") + 1)) })) };
}
const text = ({ count, authors }: Version) => [count, ...authors.slice(0, AUTHORS).map(({ name, upTo }) => `${name}-${upTo}`)].join(".");
const editedBy = ({ count, authors }: Version, name: string) => text({ count: count + 1, authors: [{ name, upTo: count + 1 }, ...authors.filter((author) => author.name !== name)] });

/** Whether version `a` of a field is shown rather than `b`. Equal counts are decided by the author, so that all agree. */
const newer = (a: Version, b: Version) => a.count > b.count || (a.count === b.count && (a.authors[0]?.name ?? "") > (b.authors[0]?.name ?? ""));

/** An edit by someone who knows both versions. */
function editedAfter(a: Version, b: Version, name: string): string {
  const [lead, other] = newer(b, a) ? [b, a] : [a, b];
  const known = [...lead.authors, ...other.authors];
  const authors = [...new Set(known.map((author) => author.name))].map((item) => ({ name: item, upTo: Math.max(...known.filter((author) => author.name === item).map(({ upTo }) => upTo)) }));
  return editedBy({ count: lead.count, authors }, name);
}

export function changedFields(a: LayerNode, b: LayerNode): string[] {
  const keys = (group: "styles" | "attrs") => (a[group] === b[group] ? [] : [...new Set([...Object.keys(a[group]), ...Object.keys(b[group])])].map((key) => `${group}.${key}`));
  const overrides = [...new Set([...(a.overrides ?? []), ...(b.overrides ?? [])])].map((field) => `overrides.${field}`);
  return [...PLAIN, "hidden", "locked", ...overrides, ...keys("styles"), ...keys("attrs")].filter((field) => !same(read(a, field), read(b, field)));
}

/** Keeps each local value with its own override marker, including a removed style or a false toggle. */
export function applyOverrides(node: LayerNode, local: LayerNode): LayerNode {
  return (local.overrides ?? []).reduce((next, key) => write(next, key, read(local, key)), node);
}

/** A name for whoever edits from here on. */
export const createAuthor = () => createId("").slice(0, 8);

/** `after` with a note for every field that differs from `before`. */
export function noteEdits(before: LayerNode, after: LayerNode, author: string): LayerNode {
  const changed = new Set(changedFields(before, after));
  if (changed.has("linkToArtboardId") || changed.has("transition")) changed.add("linkToArtboardId").add("transition");
  // Inherited values are versioned at the master. A second vote from the materialized copy
  // could win against an actual override written concurrently by someone else.
  if (after.instanceOf || after.sourceId) for (const field of changed) {
    if (isOverride(field) && !before.overrides?.includes(field) && !after.overrides?.includes(field)) changed.delete(field);
  }
  if (changed.size === 0 && before.edits === after.edits) return after;
  const edits: Record<string, string> = {};
  for (const field of new Set([...Object.keys(before.edits ?? {}), ...Object.keys(after.edits ?? {}), ...changed])) {
    const [a, b] = [version(before, field), version(after, field)];
    const last = newer(b, a) ? b : a;
    edits[field] = changed.has(field) ? editedBy(last, author) : text(last);
  }
  return Object.keys(edits).length > 0 ? { ...after, edits } : after;
}

/** Whether `a` has a newer version of a field than `b`. The order of child layers alone is not worth a write. */
export const knowsMore = (a: LayerNode, b: LayerNode): boolean => Object.keys(a.edits ?? {}).some((field) => field !== "children" && newer(version(a, field), version(b, field)));

/** `node` in its place, with each field that `other` has in a newer version. */
export function mergeVersions(node: LayerNode, other: LayerNode): LayerNode {
  const fields = Object.keys(other.edits ?? {}).filter((field) => newer(version(other, field), version(node, field)));
  if (fields.length === 0) return node;
  const merged = fields.reduce((next, field) => write(next, field, read(other, field)), node);
  return { ...merged, edits: { ...node.edits, ...Object.fromEntries(fields.map((field) => [field, other.edits![field]!])) } };
}

/**
 * Fields of `node` whose last edit `next` was made without, and which look different there. `by` narrows them down to one author.
 */
export function lostEdits(node: LayerNode, next: LayerNode, by?: string): string[] {
  if (node === next || !node.edits) return [];
  return Object.keys(node.edits).filter((field) => {
    const last = version(node, field).authors[0];
    if (field === "children" || !last || (by !== undefined && last.name !== by)) return false;
    const included = version(next, field).authors.some(({ name, upTo }) => name === last.name && upTo >= last.upTo);
    return !included && !same(read(node, field), read(next, field));
  });
}

/** Whether `node` has an edit or a move that was made after `base`. The order of the layers inside is not one. */
export const isEdited = (node: LayerNode, base: LayerNode): boolean => lostEdits(node, base).length > 0 || (node.moves ?? 0) > (base.moves ?? 0);

/**
 * `mine`, so that what it has changed since `base` is shown instead of what `theirs` has there. `replaced` names the fields that
 * `theirs` has set too. What an instance inherits is no edit, and neither is an edit that was taken back.
 */
export function putOnTop(base: LayerNode, mine: LayerNode, theirs: LayerNode, author: string): { readonly node: LayerNode; readonly replaced: readonly string[] } {
  const noted = Object.keys(mine.edits ?? {}).filter((field) => newer(version(mine, field), version(base, field)));
  const inherits = Boolean(mine.instanceOf || mine.sourceId);
  const fields = [...new Set([...noted, ...(inherits ? [] : changedFields(base, mine))])].filter((field) => field !== "children");
  const LINK = ["linkToArtboardId", "transition"];
  const changed = (field: string): boolean => (LINK.includes(field) ? LINK : [field]).some((item) => !same(read(base, item), read(mine, item)));
  const edits: Record<string, string> = { ...mine.edits };
  const replaced: string[] = [];
  const unknown = new Set(lostEdits(mine, theirs));
  for (const field of fields) {
    const [was, here, there] = [version(base, field), version(mine, field), version(theirs, field)];
    if (!changed(field)) {
      if (was.count > 0) edits[field] = text(was);
      else delete edits[field];
      continue;
    }
    const elsewhere = !same(read(base, field), read(theirs, field));
    const equal = same(read(mine, field), read(theirs, field));
    // Whoever has set it there has seen this edit, so theirs is the later one.
    if (!equal && newer(there, here) && here.authors.length > 0 && !unknown.has(field)) continue;
    if (elsewhere) replaced.push(field);
    if (equal) continue;
    if (elsewhere || newer(there, was)) edits[field] = editedAfter(here, there, author);
  }
  const { edits: _old, ...rest } = mine;
  const node = JSON.stringify(edits) === JSON.stringify(mine.edits ?? {}) ? mine : { ...rest, ...(Object.keys(edits).length > 0 ? { edits } : {}) };
  return { node, replaced };
}

/**
 * `mine` after `theirs` was stored in another artboard at the same moment. Where both have set a field since `base` and neither
 * knew of the other, `author` keeps what it has set. If all others would show `theirs`, the edit counts once more.
 */
export function putAgain(base: LayerNode, mine: LayerNode, theirs: LayerNode, author: string): { readonly node: LayerNode; readonly replaced: readonly string[] } {
  const unaware = new Set(lostEdits(theirs, mine));
  const replaced = lostEdits(mine, theirs, author).filter((field) => unaware.has(field) && newer(version(theirs, field), version(base, field)));
  const beaten = replaced.filter((field) => newer(version(theirs, field), version(mine, field)));
  if (beaten.length === 0) return { node: mine, replaced };
  return { node: { ...mine, edits: { ...mine.edits, ...Object.fromEntries(beaten.map((field) => [field, editedAfter(version(mine, field), version(theirs, field), author)])) } }, replaced };
}

/**
 * The fields in which `author` has set something in `mine` that gives way to `theirs`, although that was made without knowledge of
 * it. `sameRecord` says that `theirs` is the next version of the same record, so it is shown in any case.
 */
export const overtaken = (mine: LayerNode, theirs: LayerNode, author: string, sameRecord: boolean): string[] =>
  lostEdits(mine, theirs, author).filter((field) => sameRecord || newer(version(theirs, field), version(mine, field)));

/** The items of `list` that keep their order among each other if as few as possible are moved to get to `next`. */
function unmoved(list: readonly string[], next: readonly string[]): Set<string> {
  const place = new Map(list.map((id, i) => [id, i]));
  const ids = next.filter((id) => place.has(id));
  const best = ids.map(() => 1);
  const from = ids.map(() => -1);
  let last = ids.length > 0 ? 0 : -1;
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (place.get(ids[j]!)! < place.get(ids[i]!)! && best[j]! + 1 > best[i]!) [best[i], from[i]] = [best[j]! + 1, j];
    }
    if (best[i]! > best[last]!) last = i;
  }
  const kept = new Set<string>();
  for (let i = last; i >= 0; i = from[i]!) kept.add(ids[i]!);
  return kept;
}

/**
 * `theirs` with what `mine` has moved and added since `base`. Each of these goes behind the neighbour that it has in `mine`, and
 * a new one at the end stays at the end. What only `theirs` has moved stays there.
 */
export function joinLists(base: readonly string[], mine: readonly string[], theirs: readonly string[]): string[] {
  const [was, is] = [new Set(base), new Set(mine)];
  const old = base.filter((id) => is.has(id));
  const now = mine.filter((id) => was.has(id));
  const still = sameList(old, now) ? new Set(old) : unmoved(old, now);
  const list = theirs.filter((id) => !was.has(id) || !is.has(id) || still.has(id));
  const listed = new Set(list);
  mine.forEach((id, i) => {
    if (listed.has(id)) return;
    const neighbour = mine.slice(0, i).findLast((item) => listed.has(item));
    const atEnd = !was.has(id) && neighbour !== undefined && was.has(neighbour) && !mine.slice(i).some((item) => was.has(item));
    list.splice(atEnd ? list.length : neighbour === undefined ? 0 : list.indexOf(neighbour) + 1, 0, id);
    listed.add(id);
  });
  return list;
}

/** `mine` with the order and the new layers of both sides. Where both have moved the same layer, `mine` decides. */
export function joinChildren(base: LayerNode, mine: LayerNode, theirs: LayerNode, author: string): LayerNode {
  const [was, here, there] = [base, mine, theirs].map((node) => version(node, "children")) as [Version, Version, Version];
  if (!newer(here, was) || !newer(there, was)) return mine;
  const children = joinLists(base.children, mine.children, theirs.children);
  return { ...mine, children, edits: { ...mine.edits, children: editedAfter(here, there, author) } };
}

/**
 * A layer holds text or layers. If one person typed into an empty box while another put a layer in it, the text becomes the
 * first layer inside. Its ID follows from the box, so that it is the same everywhere.
 */
export function splitText(node: LayerNode, taken: (id: string) => LayerNode | undefined): { node: LayerNode; child: LayerNode | null } {
  const { text: typed, ...rest } = node;
  const bare: LayerNode = { ...rest, edits: { ...node.edits, text: editedBy(version(node, "text"), "split") } };
  if (!typed?.trim()) return { node: bare, child: null };
  let id = `${node.id.slice(0, 56)}-text`;
  for (let i = 2; taken(id); i += 1) {
    // Made by someone who has merged the same two versions.
    if (taken(id)!.text === typed && taken(id)!.parentId === node.id) return { node: bare, child: null };
    id = `${node.id.slice(0, 56)}-text${i}`;
  }
  const child: LayerNode = { id, tag: "span", name: typed.trim().replace(/\s+/g, " ").slice(0, 32), parentId: node.id, children: [], styles: {}, attrs: {}, text: typed };
  return { node: { ...bare, children: [id, ...node.children] }, child };
}

export function parseEdits(raw: unknown): { edits?: Record<string, string> } {
  if (typeof raw !== "object" || raw === null) return {};
  const known = (key: string) => PLAIN.some((field) => key === field) || /^(styles|attrs)\.[\w-]{1,60}$/.test(key) || isOverride(key.startsWith("overrides.") ? key.slice(10) : key);
  const edits = Object.entries(raw).filter((item): item is [string, string] => known(item[0]) && typeof item[1] === "string" && /^[1-9]\d{0,8}(\.[a-z0-9]{1,12}-[1-9]\d{0,8}){1,8}$/.test(item[1]));
  return edits.length > 0 ? { edits: Object.fromEntries(edits) } : {};
}

export const sameEdits = (a: LayerNode, b: LayerNode): boolean => a.edits === b.edits || JSON.stringify(Object.entries(a.edits ?? {}).sort()) === JSON.stringify(Object.entries(b.edits ?? {}).sort());
