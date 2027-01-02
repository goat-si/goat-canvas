import { nextFrameRevision } from "../core/frameRevision.ts";
import { repairTree } from "../core/history.ts";
import { localEdit, remapLinks } from "../core/components.ts";
import { createId, isId } from "../core/ids.ts";
import { cleanName } from "../core/sanitizer.ts";
import { sameLinks, shallowEqual, subtreeIds } from "../core/tree.ts";
import { createDoc } from "../core/pages.ts";
import { CONFLICT_PREFIX, FRAME_PREFIX, parseFrame } from "../core/records.ts";
import type { ArtboardFrame, CanvasDoc, LayerNode } from "../core/types.ts";
import { hydrateFrameAssets } from "./assets.ts";
import { type CanvasStorage, conflictCopyKeyOf, errorCode, type WriteOptions } from "./types.ts";

export interface ConflictCopyInfo {
  readonly copyKey: string;
  readonly sourceKey: string;
  readonly frameId: string | null;
  readonly timestamp: number;
  readonly name: string | null;
  readonly copyRev?: number;
}

export interface RestoreConflictOptions {
  /** Place restored copy side-by-side (default, non-destructive) or replace the frame in place. */
  readonly mode?: "side-by-side" | "replace";
  /** Delete the conflict copy after restoring it (default: true). */
  readonly dismiss?: boolean;
  /** Optional suffix for side-by-side restored artboard name. Default: " (your version)". */
  readonly nameSuffix?: string;
}

export interface RestoreConflictResult {
  readonly doc: CanvasDoc;
  readonly frameId: string;
  readonly copyKey: string;
  readonly dismissed: boolean;
  readonly copyRev: number;
  readonly copyValue: string;
  readonly backup: boolean;
}

export const COPY_SUFFIX = " (your version)";
const RESTORE_PREFIX = "conflict-restore/";
const MAX_OFFLINE_QUEUE = 64;

function assertConflictKey(copyKey: string): void {
  if (
    copyKey.includes("..")
    || copyKey.includes("\\")
    || /[\u0000-\u001f]/.test(copyKey)
    || parseConflictKey(copyKey) === null
  ) {
    throw new Error("invalid_conflict_key");
  }
}

/** Parses `conflict/<sourceKey>/<ms>` into structured metadata, or null if malformed. */
export function parseConflictKey(copyKey: string): Omit<ConflictCopyInfo, "name"> | null {
  if (!copyKey.startsWith(CONFLICT_PREFIX)) return null;
  const rest = copyKey.slice(CONFLICT_PREFIX.length);
  const slash = rest.lastIndexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  const sourceKey = rest.slice(0, slash);
  const rawStamp = rest.slice(slash + 1);
  if (!/^\d+$/.test(rawStamp)) return null;
  const timestamp = Number(rawStamp);
  if (!Number.isSafeInteger(timestamp)) return null;
  const frameId = sourceKey.startsWith(FRAME_PREFIX) ? sourceKey.slice(FRAME_PREFIX.length) : null;
  return { copyKey, sourceKey, frameId: frameId && isId(frameId) ? frameId : null, timestamp };
}

export const restoreMarkerKey = (copyKey: string): string => RESTORE_PREFIX + copyKey.slice(CONFLICT_PREFIX.length);

/** Raw v1 frames (including markers from earlier sessions) are pending until acknowledged. */
export async function readMarker(storage: CanvasStorage, copyKey: string) {
  const marker = await storage.getWithRev(restoreMarkerKey(copyKey));
  if (!marker) return null;
  const line = marker.value.indexOf("\n");
  if (line > 0) {
    const [id, page, x, y, width, height] = marker.value.slice(0, line).split(" ");
    if (isId(id) && isId(page) && [x, y, width, height].every((item) => item && Number.isFinite(Number(item)))) {
      return {
        rev: marker.rev,
        value: marker.value.slice(line + 1),
        destination: { id, page, x: Number(x), y: Number(y), width: Number(width), height: Number(height) },
      };
    }
  }
  return { ...marker, destination: null };
}

type Marker = NonNullable<Awaited<ReturnType<typeof readMarker>>>;

function hasReplacement(doc: CanvasDoc, key: string, marker: { readonly value: string | null; readonly destination: Marker["destination"] }): boolean {
  const to = marker.destination;
  const frame = to && doc.frames[to.id];
  if (!to || !frame || frame.restoredFrom !== key || frame.pageId !== to.page || frame.x !== to.x || frame.y !== to.y ||
    frame.width !== to.width || frame.height !== to.height || !marker.value) return false;
  const original = parseFrame(marker.value);
  return !!original && original.frame.id === parseConflictKey(key)?.frameId && matchesCopy(doc, to.id, original, COPY_SUFFIX);
}

/** Only a completed restore with its original content still on the canvas can age out. */
export async function pruneRestoreMarkers(storage: CanvasStorage, current: () => CanvasDoc, activeKey: string): Promise<void> {
  const keys = await storage.keys(RESTORE_PREFIX);
  const limit = 20;
  if (keys.length <= limit) return;
  const older = keys.map((key) => parseConflictKey(CONFLICT_PREFIX + key.slice(RESTORE_PREFIX.length)))
    .filter((item) => item !== null)
    .filter((item) => item.frameId && item.copyKey !== activeKey)
    .sort((a, b) => b.timestamp - a.timestamp);
  let kept = 1;
  for (const item of older) {
    const marker = await readMarker(storage, item.copyKey);
    if (!marker?.destination) continue;
    const hydratedMarker = await hydrateFrameAssets(storage, marker.value);
    const hydratedEntry = { ...marker, value: hydratedMarker };
    if (!hasReplacement(current(), item.copyKey, hydratedEntry) || ++kept <= limit) continue;
    const saved = await storage.getWithRev(FRAME_PREFIX + marker.destination.id);
    const hydratedSaved = saved ? await hydrateFrameAssets(storage, saved.value) : null;
    const frame = hydratedSaved ? parseFrame(hydratedSaved) : null;
    if (!frame || !hasReplacement(current(), item.copyKey, hydratedEntry)) continue;
    const persisted = { ...current(), frames: { [frame.frame.id]: frame.frame }, nodes: frame.nodes };
    if (hasReplacement(persisted, item.copyKey, hydratedEntry)) await storage.delete(restoreMarkerKey(item.copyKey), { expectedRev: marker.rev });
  }
}

async function readConflictCopy(storage: CanvasStorage, copyKey: string) {
  const direct = await storage.getWithRev(copyKey);
  if (direct) {
    const hydrated = await hydrateFrameAssets(storage, direct.value);
    return { ...direct, value: hydrated, wireValue: direct.value, backup: false, destination: null };
  }
  const marker = await readMarker(storage, copyKey);
  if (!marker) return null;
  const hydrated = await hydrateFrameAssets(storage, marker.value);
  return { ...marker, value: hydrated, wireValue: marker.value, backup: true };
}

/** Lists stored conflict copies newest-first, optionally filtered to one artboard frameId. */
export async function listConflictCopies(storage: CanvasStorage, frameId?: string, doc?: CanvasDoc): Promise<ConflictCopyInfo[]> {
  const prefix = frameId ? `${CONFLICT_PREFIX}${FRAME_PREFIX}${frameId}/` : CONFLICT_PREFIX;
  const [direct, backups] = await Promise.all([storage.keys(prefix), storage.keys(restoreMarkerKey(prefix))]);
  const keys = [...new Set([...direct, ...backups.map((key) => CONFLICT_PREFIX + key.slice(RESTORE_PREFIX.length))])];
  const parsed = keys
    .map((key) => parseConflictKey(key))
    .filter((entry): entry is Omit<ConflictCopyInfo, "name"> => entry !== null && (!frameId || entry.frameId === frameId))
    .sort((a, b) => b.timestamp - a.timestamp);
  const listed = await Promise.all(parsed.map(async (entry) => {
    const stored = entry.frameId ? await readConflictCopy(storage, entry.copyKey) : null;
    if (stored && doc && hasReplacement(doc, entry.copyKey, stored)) return null;
    const frame = stored?.value ? parseFrame(stored.value) : null;
    const name = frame && frame.frame.id === entry.frameId ? frame.nodes[frame.frame.id]?.name ?? null : null;
    return { ...entry, name, copyRev: stored?.rev };
  }));
  return listed.filter((entry) => entry !== null);
}

function placeCopy(doc: CanvasDoc, frame: ArtboardFrame, pageId: string) {
  const existing = doc.frames[frame.id];
  const { x, width, height } = frame;
  const left = existing?.x ?? x;
  let top = existing ? existing.y + existing.height + 80 : frame.y;
  const neighbors = Object.values(doc.frames).filter((frame) => frame.pageId === pageId && frame.x < left + width && left < frame.x + frame.width);
  for (const frame of neighbors.sort((a, b) => a.y - b.y)) {
    if (frame.y < top + height && top < frame.y + frame.height) top = frame.y + frame.height + 80;
  }
  return { left, top };
}

function restoredRoot(node: LayerNode, suffix: string): LayerNode {
  const named = { ...node, name: cleanName(node.name + suffix) };
  return node.instanceOf ? localEdit(node, named) : named;
}

export function matchesCopy(doc: CanvasDoc, id: string, record: NonNullable<ReturnType<typeof parseFrame>>, suffix: string): boolean {
  const frame = doc.frames[id]!;
  if (frame.width !== record.frame.width || frame.height !== record.frame.height) return false;
  const source = subtreeIds(record.nodes, record.frame.id);
  const target = subtreeIds(doc.nodes, id);
  if (target.length !== source.length) return false;
  const ids = new Map(source.map((item, i) => [item, target[i]!]));
  return target.every((item, i) => {
    const a = doc.nodes[item]!;
    const original = record.nodes[source[i]!]!;
    const b = i ? original : restoredRoot(original, suffix);
    return a.tag === b.tag && a.name === b.name && a.text === b.text
      && a.locked === b.locked && a.hidden === b.hidden && a.children.length === b.children.length
      && sameLinks(a, remapLinks(b, ids)) && shallowEqual(a.attrs, b.attrs) && shallowEqual(a.styles, b.styles);
  });
}

/** What a stored artboard shows, and where. It is the same text for the same design, because IDs, revisions and edit notes do not count. `withIds` tells apart which of two equal layers comes first. */
export function lookOf(value: string, withIds = false): string {
  const record = parseFrame(value);
  if (!record) return value;
  const { pageId, x, y, width, height, id } = record.frame;
  const layers = subtreeIds(record.nodes, id);
  const numbers = new Map(layers.map((layer, i) => [layer, `#${i}`]));
  const sorted = (map: Readonly<Record<string, string>>) => Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([pageId, x, y, width, height, ...(withIds ? layers : []), ...layers.map((layer) => {
    const node = remapLinks(record.nodes[layer]!, numbers);
    return [node.tag, node.name, node.text ?? null, Boolean(node.hidden), Boolean(node.locked), node.children.length, sorted(node.styles), sorted(node.attrs),
      node.component ?? null, node.instanceOf ?? null, node.sourceId ?? null, node.overrides ?? [], node.linkToArtboardId ?? null, node.transition ?? null];
  })]);
}

/** Restores a conflict copy into `doc` (side-by-side by default so neither version is lost) and optionally dismisses the copy. */
export async function restoreConflictCopy(
  storage: CanvasStorage,
  doc: CanvasDoc,
  copyKey: string,
  options: RestoreConflictOptions = {},
): Promise<RestoreConflictResult> {
  assertConflictKey(copyKey);
  const stored = await readConflictCopy(storage, copyKey);
  const parsed = stored?.value ? parseFrame(stored.value, [], false) : null;
  if (!stored || !parsed || parsed.frame.id !== parseConflictKey(copyKey)?.frameId) throw new Error("conflict_copy_unreadable");

  const mode = options.mode ?? "side-by-side";
  const suffix = options.nameSuffix ?? COPY_SUFFIX;
  const previous = mode === "side-by-side" && Object.values(doc.frames).find((frame) =>
    frame.restoredFrom === copyKey && matchesCopy(doc, frame.id, parsed, suffix));
  const pageId = doc.pages.some((page) => page.id === parsed.frame.pageId)
    ? parsed.frame.pageId
    : (doc.pages[0]?.id ?? createDoc().pages[0]!.id);

  let nextDoc: CanvasDoc;
  let restoredFrameId: string;

  if (previous) {
    restoredFrameId = previous.id;
    nextDoc = doc;
  } else if (mode === "replace" && doc.frames[parsed.frame.id]) {
    restoredFrameId = parsed.frame.id;
    const existing = doc.frames[restoredFrameId]!;
    const nextNodes: Record<string, LayerNode> = { ...doc.nodes };
    // Remove old subtree nodes belonging exclusively to this frame.
    const queue = [restoredFrameId];
    while (queue.length > 0) {
      const current = queue.pop()!;
      const node = nextNodes[current];
      if (!node) continue;
      for (const child of node.children) queue.push(child);
      delete nextNodes[current];
    }
    // Remap any non-root ID that now collides with another artboard/node so unrelated frames are never corrupted.
    const idMap = new Map<string, string>();
    const used = new Set<string>([...Object.keys(nextNodes), ...Object.keys(doc.frames), ...Object.keys(parsed.nodes)]);
    for (const id of Object.keys(parsed.nodes)) {
      if (id === restoredFrameId) {
        idMap.set(id, id);
      } else if (nextNodes[id] || doc.frames[id]) {
        let fresh = createId("layer");
        while (used.has(fresh)) fresh = createId("layer");
        used.add(fresh);
        idMap.set(id, fresh);
      } else {
        idMap.set(id, id);
      }
    }
    for (const [oldId, node] of Object.entries(parsed.nodes)) {
      const newId = idMap.get(oldId)!;
      const isRoot = oldId === restoredFrameId;
      nextNodes[newId] = {
        ...remapLinks(node, idMap),
        id: newId,
        parentId: isRoot ? null : (node.parentId ? (idMap.get(node.parentId) ?? restoredFrameId) : restoredFrameId),
        children: node.children.map((child) => idMap.get(child)).filter((child): child is string => Boolean(child)),
      };
    }
    const nextFrame: ArtboardFrame = {
      ...parsed.frame,
      pageId,
      rev: nextFrameRevision(Math.max(existing.rev, parsed.frame.rev)),
    };
    nextDoc = repairTree({
      ...doc,
      frames: { ...doc.frames, [restoredFrameId]: nextFrame },
      nodes: nextNodes,
    });
  } else {
    // Non-destructive side-by-side clone with fresh non-colliding IDs.
    const idMap = new Map<string, string>();
    const used = new Set<string>(doc.pages.map((page) => page.id));
    const allocate = (prefix: string) => {
      let candidate = createId(prefix);
      while (doc.nodes[candidate] || doc.frames[candidate] || used.has(candidate)) {
        candidate = createId(prefix);
      }
      used.add(candidate);
      return candidate;
    };
    for (const id of Object.keys(parsed.nodes)) {
      idMap.set(id, allocate(id === parsed.frame.id ? "frame" : "layer"));
    }
    restoredFrameId = idMap.get(parsed.frame.id)!;
    const { left, top } = placeCopy(doc, parsed.frame, pageId);
    const nextNodes: Record<string, LayerNode> = { ...doc.nodes };
    for (const [oldId, node] of Object.entries(parsed.nodes)) {
      const newId = idMap.get(oldId)!;
      const isRoot = oldId === parsed.frame.id;
      nextNodes[newId] = {
        ...remapLinks(isRoot ? restoredRoot(node, suffix) : node, idMap),
        id: newId,
        parentId: isRoot ? null : (node.parentId ? (idMap.get(node.parentId) ?? restoredFrameId) : restoredFrameId),
        children: node.children.map((child) => idMap.get(child)).filter((child): child is string => Boolean(child)),
      };
    }
    const nextFrame: ArtboardFrame = {
      ...parsed.frame,
      id: restoredFrameId,
      restoredFrom: copyKey,
      pageId,
      x: left, y: top,
      rev: 1,
    };
    const pages = doc.pages.map((page) =>
      page.id === pageId ? { ...page, frameIds: [...page.frameIds, restoredFrameId] } : page,
    );
    nextDoc = repairTree({
      ...doc,
      pages,
      frames: { ...doc.frames, [restoredFrameId]: nextFrame },
      nodes: nextNodes,
    });
  }

  let dismissed = false;
  if (options.dismiss !== false) {
    dismissed = await dismissConflictCopy(storage, copyKey, stored.rev);
  }
  return { doc: nextDoc, frameId: restoredFrameId, copyKey, copyRev: stored.rev, copyValue: stored.wireValue, backup: stored.backup, dismissed };
}

/** Permanently deletes a single conflict copy key (`conflict/...`). Refuses non-conflict keys. */
export async function dismissConflictCopy(storage: CanvasStorage, copyKey: string, expectedRev?: number): Promise<boolean> {
  assertConflictKey(copyKey);
  const backup = restoreMarkerKey(copyKey);
  const stored = await readMarker(storage, copyKey);
  const direct = await storage.getWithRev(copyKey);
  const options = expectedRev === undefined ? undefined : { expectedRev };
  if (!direct) return stored ? storage.delete(backup, options) : false;
  const removed = await storage.delete(copyKey, options);
  if (stored && stored.value === direct.value) await storage.delete(backup, { expectedRev: stored.rev });
  return removed;
}

export interface QueuedWrite {
  readonly key: string;
  readonly value: string | null;
  readonly expectedRev?: number;
  readonly keepConflict?: boolean;
  readonly queuedAt: number;
}

export interface ReplayOutcome {
  readonly applied: number;
  readonly conflicts: readonly { readonly key: string; readonly conflictKey: string | null }[];
  readonly failed: readonly { readonly key: string; readonly code: string }[];
  readonly remaining: number;
}

/**
 * Bounded, key-coalescing offline write queue. Keeps the newest pending write per key up to `maxEntries`
 * (default 64) and replays them in FIFO order with optimistic `expectedRev` + `keepConflict: true`.
 */
export class OfflineWriteQueue {
  readonly maxEntries: number;
  private readonly entries = new Map<string, QueuedWrite>();
  private evictedCount = 0;

  constructor(maxEntries = MAX_OFFLINE_QUEUE) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("invalid_max_entries");
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  get evicted(): number {
    return this.evictedCount;
  }

  pendingKeys(): string[] {
    return [...this.entries.keys()];
  }

  enqueue(key: string, value: string | null, options?: WriteOptions): void {
    const existing = this.entries.get(key);
    if (existing) {
      // Preserve earliest expectedRev if caller omitted it on coalesced follow-up, else use newest.
      const expectedRev = options?.expectedRev ?? existing.expectedRev;
      const keepConflict = options?.keepConflict ?? existing.keepConflict ?? (expectedRev !== undefined);
      this.entries.delete(key);
      this.entries.set(key, { key, value, ...(expectedRev !== undefined ? { expectedRev } : {}), keepConflict, queuedAt: Date.now() });
      return;
    }
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
        this.evictedCount += 1;
      }
    }
    const expectedRev = options?.expectedRev;
    const keepConflict = options?.keepConflict ?? (expectedRev !== undefined);
    this.entries.set(key, { key, value, ...(expectedRev !== undefined ? { expectedRev } : {}), keepConflict, queuedAt: Date.now() });
  }

  clear(): void {
    this.entries.clear();
  }

  async replay(storage: CanvasStorage): Promise<ReplayOutcome> {
    let applied = 0;
    const conflicts: { key: string; conflictKey: string | null }[] = [];
    const failed: { key: string; code: string }[] = [];
    for (const [key, item] of [...this.entries]) {
      const options: WriteOptions | undefined = item.expectedRev === undefined
        ? undefined
        : { expectedRev: item.expectedRev, keepConflict: item.keepConflict ?? true };
      try {
        if (item.value === null) await storage.delete(key, options);
        else await storage.set(key, item.value, options);
        if (this.entries.get(key) === item) this.entries.delete(key);
        applied += 1;
      } catch (error) {
        const code = errorCode(error);
        if (code === "conflict") {
          const conflictKey = conflictCopyKeyOf(error);
          if (this.entries.get(key) === item) this.entries.delete(key);
          conflicts.push({ key, conflictKey });
        } else {
          failed.push({ key, code });
        }
      }
    }
    return { applied, conflicts, failed, remaining: this.entries.size };
  }
}
