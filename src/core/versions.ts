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

/** Whether `next` was made with knowledge of every edit whose last author in `node` is `by`. */
export const includesEdits = (node: LayerNode, next: LayerNode, by: string): boolean => Object.keys(node.edits ?? {}).every((field) => {
  const last = version(node, field).authors[0];
  return last?.name !== by || version(next, field).authors.some(({ name, upTo }) => name === by && upTo >= last.upTo);
});

/** Whether `next` was made with knowledge of an edit that `node` has and `base` has not. */
export const knowsEdit = (node: LayerNode, base: LayerNode, next: LayerNode): boolean => Object.keys(node.edits ?? {}).some((field) => {
  const last = version(node, field).authors[0];
  return node.edits![field] !== base.edits?.[field] && last !== undefined && version(next, field).authors.some(({ name, upTo }) => name === last.name && upTo >= last.upTo);
});

/** A name for whoever edits from here on. */
export const createAuthor = () => createId("").slice(0, 8);
/** The names of agents begin like this. Those of people are shorter. If both have edited a field as often, the person's name wins. */
const AGENT = "0agent";
export const createAgent = () => AGENT + createId("").slice(0, 6);
/** Whether an agent has set this field last. What has no note can come from a person. */
export const isAgents = (node: LayerNode, field: string): boolean => version(node, field).authors[0]?.name.startsWith(AGENT) ?? false;

export const lastAuthor = (node: LayerNode, field: string): string | undefined => version(node, field).authors[0]?.name;

/** Whether both hold the same value of the same author. A save that joins it with other edits gives it a new note. */
export const isSameEdit = (a: LayerNode, b: LayerNode, field: string): boolean => same(read(a, field), read(b, field)) && lastAuthor(a, field) === lastAuthor(b, field);

/** Whether nothing was done to the layer itself since `was`. It can have gone to another artboard with the group around it. */
export const isOnlyCarried = (now: LayerNode, was: LayerNode): boolean => now.parentId !== null && now.parentId === was.parentId && lostEdits(now, was).length === 0;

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

/** Whether `a` has a newer version of a field than `b`. Of the child layers only their order counts, because each of them names its parent. */
export const knowsMore = (a: LayerNode, b: LayerNode): boolean => Object.keys(a.edits ?? {}).some((field) => newer(version(a, field), version(b, field)) &&
  (field !== "children" || !sameList(orderOf(a.children, b.children), orderOf(b.children, a.children))));

/** `node` in its place, with each field that `other` has in a newer version. */
export function mergeVersions(node: LayerNode, other: LayerNode): LayerNode {
  const fields = Object.keys(other.edits ?? {}).filter((field) => newer(version(other, field), version(node, field)));
  if (fields.length === 0) return node;
  const both = fields.reduce((next, field) => write(next, field, read(other, field)), node);
  // One side can have let the instance go while the other one has edited something in it. A plain layer overrides nothing.
  const merged = both.instanceOf || both.sourceId ? both : withOverrides(both, []);
  return { ...merged, edits: { ...node.edits, ...Object.fromEntries(fields.map((field) => [field, other.edits![field]!])) } };
}

/**
 * Fields of `node` whose last edit `next` was made without, and which look different there. `by` narrows them down to these authors.
 */
export function lostEdits(node: LayerNode, next: LayerNode, by?: ReadonlySet<string>): string[] {
  if (node === next || !node.edits) return [];
  return Object.keys(node.edits).filter((field) => {
    const last = version(node, field).authors[0];
    if (field === "children" || !last || (by && !by.has(last.name))) return false;
    const included = version(next, field).authors.some(({ name, upTo }) => name === last.name && upTo >= last.upTo);
    return !included && !same(read(node, field), read(next, field));
  });
}

const orderOf = (list: readonly string[], other: readonly string[]) => list.filter((id) => other.includes(id));
/** Whether `next` has the layers inside in another order than `node`, in which `by` has changed the list last, without knowing of that. */
export function losesOrder(node: LayerNode, next: LayerNode, by: ReadonlySet<string>): boolean {
  const last = version(node, "children").authors[0];
  return last !== undefined && by.has(last.name) && !sameList(orderOf(node.children, next.children), orderOf(next.children, node.children)) &&
    !version(next, "children").authors.some(({ name, upTo }) => name === last.name && upTo >= last.upTo);
}

/** `node` with the value that `mine` has in this field, noted as an edit by someone who knows that of `theirs` too. */
export function setLast(node: LayerNode, field: string, mine: LayerNode, theirs: LayerNode, author: string): LayerNode {
  return { ...write(node, field, read(mine, field)), edits: { ...node.edits, [field]: editedAfter(version(mine, field), version(theirs, field), author) } };
}

/** How often a field has been edited. */
export const editCount = (node: LayerNode, field: string): number => version(node, field).count;

/**
 * A layer holds text or layers. If one person typed into an empty box while another put a layer in it, the text becomes the
 * first layer inside. Its ID follows from the box, so that it is the same everywhere.
 */
function splitText(node: LayerNode, taken: (id: string) => LayerNode | undefined): { node: LayerNode; child: LayerNode | null } {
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

/** Does that for every layer in `nodes` that holds both. Answers the new layers, each with the box that its text came from. */
export function splitTexts(nodes: Record<string, LayerNode>): ReadonlyMap<string, string> {
  const made = new Map<string, string>();
  for (const id of Object.keys(nodes)) {
    if (nodes[id]!.text === undefined || nodes[id]!.children.length === 0) continue;
    const { node, child } = splitText(nodes[id]!, (wanted) => nodes[wanted]);
    nodes[id] = node;
    if (!child) continue;
    nodes[child.id] = child;
    made.set(child.id, id);
  }
  return made;
}

export function parseEdits(raw: unknown): { edits?: Record<string, string> } {
  if (typeof raw !== "object" || raw === null) return {};
  const known = (key: string) => PLAIN.some((field) => key === field) || /^(styles|attrs)\.[\w-]{1,60}$/.test(key) || isOverride(key.startsWith("overrides.") ? key.slice(10) : key);
  const edits = Object.entries(raw).filter((item): item is [string, string] => known(item[0]) && typeof item[1] === "string" && /^[1-9]\d{0,8}(\.[a-z0-9]{1,12}-[1-9]\d{0,8}){1,8}$/.test(item[1]));
  return edits.length > 0 ? { edits: Object.fromEntries(edits) } : {};
}

export const sameEdits = (a: LayerNode, b: LayerNode): boolean => a.edits === b.edits || JSON.stringify(Object.entries(a.edits ?? {}).sort()) === JSON.stringify(Object.entries(b.edits ?? {}).sort());
