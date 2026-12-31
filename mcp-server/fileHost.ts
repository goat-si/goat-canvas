import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { addComment, replyToComment, resolveComment } from "../src/core/comments.ts";
import { diffDocs } from "../src/core/history.ts";
import { createDoc } from "../src/core/pages.ts";
import { applyLayerPatches } from "../src/core/patch.ts";
import { composeFrames, type FrameRecord, parseComment, parseFrame, parseIndex, serializeComment, serializeFrame, serializeIndex } from "../src/core/records.ts";
import { createDemoDoc } from "../src/core/seed.ts";
import type { CanvasDoc } from "../src/core/types.ts";
import type { McpHost } from "../src/mcp/engine.ts";
import { chromeScreenshot } from "./chromeShot.ts";

/** A canvas document in one JSON file, made of the same records the app stores. */
interface FileFormat {
  readonly v: 1;
  readonly index: string;
  readonly frames: readonly string[];
  readonly comments: readonly string[];
}

export function encodeDoc(doc: CanvasDoc): string {
  const file: FileFormat = {
    v: 1, index: serializeIndex({ name: doc.name, pages: doc.pages, tokens: doc.tokens, deletedFrames: [] }),
    frames: Object.keys(doc.frames).map((id) => serializeFrame(doc, id)!), comments: Object.values(doc.comments).map(serializeComment),
  };
  return `${JSON.stringify(file, null, 1)}\n`;
}

/** Reads a document file. Every layer passes the sanitizer again. Throws if any part is damaged, so that nothing is overwritten. */
export function decodeDoc(text: string): CanvasDoc {
  const file = JSON.parse(text) as FileFormat;
  const index = file?.v === 1 ? parseIndex(file.index) : null;
  if (!index || !Array.isArray(file.frames) || !Array.isArray(file.comments)) throw new Error("not a GOAT Canvas document");
  let doc: CanvasDoc = { ...createDoc(index.name), pages: index.pages, tokens: index.tokens };
  const records: FrameRecord[] = [];
  for (const item of file.frames) {
    const record = parseFrame(item);
    if (!record) throw new Error("an artboard in the document is damaged");
    records.push(record);
  }
  doc = composeFrames(doc, records).doc;
  for (const item of file.comments) {
    const comment = parseComment(item);
    if (!comment) throw new Error("a comment in the document is damaged");
    doc = { ...doc, comments: { ...doc.comments, [comment.id]: comment } };
  }
  return doc;
}

const LOCK_WAIT_MS = 5000;
const LOCK_DEAD_MS = 30_000;

const isCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException | null)?.code === code;
/** Makes a file that only one process can make. Answers false if it exists. */
const make = (file: string, text: string) => writeFile(file, text, { flag: "wx" }).then(() => true, (error) => (isCode(error, "EEXIST") ? false : Promise.reject(error)));
const read = (file: string) => readFile(file, "utf8").catch(() => null);
const isDead = (file: string) => stat(file).then(({ mtimeMs }) => Date.now() - mtimeMs > LOCK_DEAD_MS, () => false);

/**
 * Removes the lock of an owner that has crashed. Several waiters can see the same dead lock, and the slowest must not
 * remove the lock that the fastest has taken since. So one waiter at a time claims the right to clear, looks at the lock
 * once more, and moves away exactly the one it saw.
 */
async function clearDead(lock: string, token: string): Promise<void> {
  // Older versions made a folder as their lock. It has no owner to read, and counts as one without a name.
  const look = () => stat(lock).then((found) => (found.isDirectory() ? "" : read(lock)), () => null);
  const seen = await look();
  if (seen === null) return;
  const claim = `${lock}.claim-dead`;
  if (!(await make(claim, token))) {
    if (await isDead(claim)) await rename(claim, `${claim}.${token}`).then(() => rm(`${claim}.${token}`, { force: true }), () => {});
    return;
  }
  try {
    if ((await look()) !== seen || !(await isDead(lock))) return;
    const away = `${lock}.${token}`;
    await rename(lock, away);
    await rm(away, { force: true, recursive: true });
  } finally {
    if ((await read(claim)) === token) await rm(claim, { force: true });
  }
}

/**
 * Holds `<path>.lock` while `work` runs, so that two servers on one file take turns. The lock names its owner. `work` calls
 * `held` right before it writes: an owner that slept for so long that it was given up must not write any more.
 */
export async function withLock<T>(path: string, work: (held: () => Promise<void>) => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const token = randomUUID();
  for (const start = Date.now(); !(await make(lock, token)); ) {
    if (await isDead(lock)) await clearDead(lock, token);
    if (Date.now() - start > LOCK_WAIT_MS) throw new Error("the document is in use by another server");
    await new Promise((resolve) => setTimeout(resolve, 5 + Math.random() * 20));
  }
  try {
    return await work(async () => {
      if ((await read(lock)) !== token) throw new Error("the document was taken over by another server. Nothing was written");
    });
  } finally {
    if ((await read(lock)) === token) await rm(lock, { force: true });
  }
}

const isMissing = (error: unknown) => isCode(error, "ENOENT");

/** Opens the document at `path`, or makes one there. Without a path the document lives as long as the process. */
export async function openFileHost(path: string | null, demo: boolean): Promise<McpHost> {
  let doc = demo ? createDemoDoc() : createDoc();
  let known = "";
  let held = async () => {};
  const save = async (next: CanvasDoc) => {
    if (path) {
      // Written beside the old file and swapped, so that a crash leaves one whole version.
      const draft = `${path}.${randomUUID().slice(0, 8)}.tmp`;
      const text = encodeDoc(next);
      await writeFile(draft, text);
      try {
        await held();
        await rename(draft, path);
      } finally {
        await rm(draft, { force: true });
      }
      known = text;
    }
    doc = next;
  };
  const refresh = async (file: string) => {
    try {
      const text = await readFile(file, "utf8");
      if (text !== known) doc = decodeDoc(text);
      known = text;
    } catch (error) {
      if (isMissing(error)) return false;
      throw new Error(`${file}: ${error instanceof Error ? error.message : "cannot be read"}`);
    }
    return true;
  };
  const locked = <T>(file: string, work: () => Promise<T>) => withLock(file, (check) => {
    held = check;
    return work();
  });
  if (path) await locked(path, async () => {
    if (!(await refresh(path))) await save(doc);
  });
  return {
    live: false,
    getDoc: () => doc,
    getPageId: () => doc.pages[0]!.id,
    getSelection: () => [],
    async patch(ops, label) {
      const result = applyLayerPatches(doc, ops);
      if (diffDocs(doc, result.doc, label)) await save(result.doc);
      return result;
    },
    async comment(anchor, author, body) {
      const { doc: next, comment } = addComment(doc, anchor, author, body);
      await save(next);
      return comment;
    },
    reply: (id, author, body) => save(replyToComment(doc, id, author, body)),
    resolve: (id, resolved) => save(resolveComment(doc, id, resolved)),
    screenshot: (id, scale) => chromeScreenshot(doc, id, scale),
    async exclusive(writes, work) {
      if (!path) return work();
      const run = async () => {
        await refresh(path);
        return work();
      };
      return writes ? locked(path, run) : run();
    },
  };
}
