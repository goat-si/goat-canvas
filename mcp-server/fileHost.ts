import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { addComment, replyToComment, resolveComment } from "../src/core/comments.ts";
import { diffDocs } from "../src/core/history.ts";
import { createDoc } from "../src/core/pages.ts";
import { applyLayerPatches } from "../src/core/patch.ts";
import { adoptFrame, parseComment, parseFrame, parseIndex, serializeComment, serializeFrame, serializeIndex } from "../src/core/records.ts";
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
    v: 1, index: serializeIndex({ name: doc.name, pages: doc.pages, deletedFrames: [] }),
    frames: Object.keys(doc.frames).map((id) => serializeFrame(doc, id)!), comments: Object.values(doc.comments).map(serializeComment),
  };
  return `${JSON.stringify(file, null, 1)}\n`;
}

/** Reads a document file. Every layer passes the sanitizer again. Throws if any part is damaged, so that nothing is overwritten. */
export function decodeDoc(text: string): CanvasDoc {
  const file = JSON.parse(text) as FileFormat;
  const index = file?.v === 1 ? parseIndex(file.index) : null;
  if (!index || !Array.isArray(file.frames) || !Array.isArray(file.comments)) throw new Error("not a GOAT Canvas document");
  let doc: CanvasDoc = { ...createDoc(index.name), pages: index.pages };
  for (const item of file.frames) {
    const record = parseFrame(item);
    if (!record) throw new Error("an artboard in the document is damaged");
    doc = adoptFrame(doc, record).doc;
  }
  for (const item of file.comments) {
    const comment = parseComment(item);
    if (!comment) throw new Error("a comment in the document is damaged");
    doc = { ...doc, comments: { ...doc.comments, [comment.id]: comment } };
  }
  return doc;
}

const LOCK_WAIT_MS = 5000;
const LOCK_DEAD_MS = 30_000;

/** Holds `<path>.lock` while `work` runs, so that two servers on one file take turns. A lock left by a crash expires. */
async function withLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  for (const start = Date.now(); ; ) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = await stat(lock).then(({ mtimeMs }) => Date.now() - mtimeMs, () => 0);
      if (age > LOCK_DEAD_MS) await rm(lock, { recursive: true, force: true });
      else if (Date.now() - start > LOCK_WAIT_MS) throw new Error("the document is in use by another server");
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** Opens the document at `path`, or makes one there. Without a path the document lives as long as the process. */
export async function openFileHost(path: string | null, demo: boolean): Promise<McpHost> {
  let doc = demo ? createDemoDoc() : createDoc();
  let known = "";
  const save = async (next: CanvasDoc) => {
    if (path) {
      // Written beside the old file and swapped, so that a crash leaves one whole version.
      const draft = `${path}.${randomUUID().slice(0, 8)}.tmp`;
      const text = encodeDoc(next);
      await writeFile(draft, text);
      await rename(draft, path);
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
  if (path) await withLock(path, async () => {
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
      return writes ? withLock(path, run) : run();
    },
  };
}
