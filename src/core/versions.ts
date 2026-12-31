import { createId } from "./ids.ts";
import type { LayerNode } from "./types.ts";

/**
 * A layer notes the edits of each of its fields in `edits`, under names such as `text` or `styles.color`: how many there were,
 * and up to which one each author is included, the last author first, as in `7.k2f9-7.x81b-3`. When two stored versions of a
 * layer meet, each field comes from the version that edited it more often. Everyone who has read the same two versions gets
 * the same layer, whatever came first. The authors tell whether one version was made with knowledge of the other: it was, if
 * it includes the other's author up to that edit.
 */
type FieldValue = string | boolean | readonly string[] | undefined;

const PLAIN = ["name", "text", "children"] as const;

function read(node: LayerNode, field: string): FieldValue {
  if (field === "hidden" || field === "locked") return node[field] === true ? true : undefined;
  if (field === "name" || field === "text" || field === "children") return node[field];
  if (field.startsWith("styles.")) return own(node.styles, field.slice(7));
  return field.startsWith("attrs.") ? own(node.attrs, field.slice(6)) : undefined;
}
const own = (map: Readonly<Record<string, string>>, key: string) => (Object.hasOwn(map, key) ? map[key] : undefined);
const same = (a: FieldValue, b: FieldValue) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => item === b[i]));

function write(node: LayerNode, field: string, value: FieldValue): LayerNode {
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

function changedFields(a: LayerNode, b: LayerNode): string[] {
  const keys = (group: "styles" | "attrs") => (a[group] === b[group] ? [] : [...new Set([...Object.keys(a[group]), ...Object.keys(b[group])])].map((key) => `${group}.${key}`));
  return [...PLAIN, "hidden", "locked", ...keys("styles"), ...keys("attrs")].filter((field) => !same(read(a, field), read(b, field)));
}

/** A name for whoever edits from here on. */
export const createAuthor = () => createId("").slice(0, 8);

/** `after` with a note for every field that differs from `before`. */
export function noteEdits(before: LayerNode, after: LayerNode, author: string): LayerNode {
  const changed = new Set(changedFields(before, after));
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
    if (taken(id)!.text === typed) return { node: bare, child: null };
    id = `${node.id.slice(0, 56)}-text${i}`;
  }
  const child: LayerNode = { id, tag: "span", name: typed.trim().replace(/\s+/g, " ").slice(0, 32), parentId: node.id, children: [], styles: {}, attrs: {}, text: typed };
  return { node: { ...bare, children: [id, ...node.children] }, child };
}

export function parseEdits(raw: unknown): { edits?: Record<string, string> } {
  if (typeof raw !== "object" || raw === null) return {};
  const edits = Object.entries(raw).filter((item): item is [string, string] => /^(name|text|children|hidden|locked|(styles|attrs)\.[\w-]{1,60})$/.test(item[0]) && typeof item[1] === "string" && /^[1-9]\d{0,8}(\.[a-z0-9]{1,12}-[1-9]\d{0,8}){1,8}$/.test(item[1]));
  return edits.length > 0 ? { edits: Object.fromEntries(edits) } : {};
}

export const sameEdits = (a: LayerNode, b: LayerNode): boolean => a.edits === b.edits || JSON.stringify(Object.entries(a.edits ?? {}).sort()) === JSON.stringify(Object.entries(b.edits ?? {}).sort());
