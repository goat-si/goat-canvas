import { createId, isId } from "./ids.ts";
import { cleanText } from "./sanitizer.ts";
import { rootIdOf } from "./tree.ts";
import type { CanvasComment, CanvasDoc, CommentMessage } from "./types.ts";

export interface CommentAnchor {
  readonly pageId: string;
  readonly frameId?: string;
  readonly nodeId?: string;
  readonly u?: number;
  readonly v?: number;
  readonly x?: number;
  readonly y?: number;
}

const MAX_BODY = 4000;
export const MAX_MESSAGES = 500;
/** What is read from the storage. Several people can write the last message of a thread at once, and none of them is cut off. */
export const MAX_STORED_MESSAGES = 2 * MAX_MESSAGES;
const message = (author: string, body: string, at: number): CommentMessage => ({
  id: createId("m"), author: cleanText(author).trim().slice(0, 60) || "You", body: cleanText(body).trim().slice(0, MAX_BODY), at,
});
const put = (doc: CanvasDoc, comment: CanvasComment): CanvasDoc => ({ ...doc, comments: { ...doc.comments, [comment.id]: comment } });
const unit = (value: number | undefined) => (typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5);

export function addComment(doc: CanvasDoc, anchor: CommentAnchor, author: string, body: string, at = Date.now()): { doc: CanvasDoc; comment: CanvasComment } {
  if (!cleanText(body).trim()) throw new Error("A comment needs text");
  const frameId = anchor.nodeId ? rootIdOf(doc, anchor.nodeId) ?? undefined : anchor.frameId;
  const pageId = (frameId && doc.frames[frameId]?.pageId) || anchor.pageId;
  const comment: CanvasComment = {
    id: createId("c"), pageId, ...(frameId ? { frameId } : {}), ...(anchor.nodeId ? { nodeId: anchor.nodeId } : {}),
    u: unit(anchor.u), v: unit(anchor.v), x: Math.round(anchor.x ?? 0), y: Math.round(anchor.y ?? 0), resolved: false,
    messages: [message(author, body, at)],
  };
  return { doc: put(doc, comment), comment };
}

function existing(doc: CanvasDoc, id: string): CanvasComment {
  const comment = isId(id) ? doc.comments[id] : undefined;
  if (!comment) throw new Error(`No comment ${id}`);
  return comment;
}

export function replyToComment(doc: CanvasDoc, id: string, author: string, body: string, at = Date.now()): CanvasDoc {
  const comment = existing(doc, id);
  if (!cleanText(body).trim()) throw new Error("A reply needs text");
  return put(doc, { ...comment, messages: [...comment.messages, message(author, body, at)] });
}

export function resolveComment(doc: CanvasDoc, id: string, resolved: boolean): CanvasDoc {
  const comment = existing(doc, id);
  return comment.resolved === resolved ? doc : put(doc, { ...comment, resolved });
}

export function deleteComment(doc: CanvasDoc, id: string): CanvasDoc {
  existing(doc, id);
  const { [id]: _removed, ...comments } = doc.comments;
  return { ...doc, comments };
}

/** Comments on a page in reading order. Those of a deleted artboard stay stored, so that undo brings them back. */
export function visibleComments(doc: CanvasDoc, pageId?: string): CanvasComment[] {
  return Object.values(doc.comments)
    .filter((comment) => (!pageId || comment.pageId === pageId) && (!comment.frameId || doc.frames[comment.frameId]))
    .sort((a, b) => (a.messages[0]?.at ?? 0) - (b.messages[0]?.at ?? 0));
}
