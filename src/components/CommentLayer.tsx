import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useT } from "../app/locale.ts";
import { readPreference, writePreference } from "../app/preferences.ts";
import { type CommentAnchor, visibleComments } from "../core/comments.ts";
import { sameList } from "../core/tree.ts";
import type { CanvasComment } from "../core/types.ts";
import type { CanvasView } from "../interaction/canvasView.ts";
import { isImeKey } from "../interaction/ime.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";

/** Where a comment points on screen: into its layer, or to its place on the artboard if the layer is gone. */
function anchorPoint(view: CanvasView, anchor: CommentAnchor) {
  const layer = anchor.nodeId ? view.overlay.rectOf(anchor.nodeId) : null;
  if (layer) return { x: layer.x + layer.width * (anchor.u ?? 0.5), y: layer.y + layer.height * (anchor.v ?? 0.5) };
  const { x, y, z } = view.camera.camera;
  const frame = anchor.frameId ? view.overlay.rectOf(anchor.frameId) : { x, y };
  return frame ? { x: frame.x + (anchor.x ?? 0) * z, y: frame.y + (anchor.y ?? 0) * z } : null;
}

let author = "";
export function readAuthor(): string {
  author ||= readPreference("author") ?? "";
  return author;
}
function saveAuthor(name: string): string {
  author = name.trim();
  writePreference("author", author);
  return author || "Guest";
}

function Pin({ comment, number }: { comment: CanvasComment; number: number }) {
  const t = useT();
  const { editor, view } = useApp();
  const open = useEditor((state) => state.openComment?.kind === "thread" && state.openComment.id === comment.id);
  const pin = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = pin.current!;
    return view.overlay.follow(element, () => {
      const at = anchorPoint(view, comment);
      return () => {
        element.style.visibility = at ? "visible" : "hidden";
        if (at) element.style.transform = `translate(${at.x}px, ${at.y}px) translate(-50%, -100%)`;
      };
    });
  }, [comment, view]);
  return (
    <button ref={pin} type="button" className="pin" aria-pressed={open} data-testid="comment-pin" aria-label={t("Comment {n} by {name}", { n: number, name: comment.messages[0]!.author })} onClick={() => editor.set({ openComment: open ? null : { kind: "thread", id: comment.id } })}>{number}</button>
  );
}

function Composer({ label, action, onSubmit }: { label: string; action: string; onSubmit: (author: string, body: string) => void }) {
  const t = useT();
  const [body, setBody] = useState("");
  const [name, setName] = useState(readAuthor);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus({ preventScroll: true }), []);
  const submit = () => {
    if (!body.trim()) return;
    onSubmit(saveAuthor(name), body);
    setBody("");
  };
  // An implicit form submit from the name field carries no composition flags.
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || isImeKey(event.nativeEvent)) return;
    event.preventDefault();
    submit();
  };
  return (
    <div className="composer">
      <textarea ref={field} rows={2} value={body} aria-label={t(label)} placeholder={t(label)} onChange={(event) => setBody(event.target.value)} onKeyDown={onKey} />
      <div>
      <input value={name} aria-label={t("Your name")} placeholder={t("Your name")} autoComplete="off" onChange={(event) => setName(event.target.value)} onKeyDown={onKey} />
      <button type="button" onClick={submit} className="button is-solid" disabled={!body.trim()}>{t(action)}</button>
      </div>
    </div>
  );
}

const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Messages({ comment }: { comment: CanvasComment }) {
  return (
    <ul className="messages">
      {comment.messages.map((message) => (
        <li key={message.id}><header><strong>{message.author}</strong><time dateTime={new Date(message.at).toISOString()}>{time.format(message.at)}</time></header><p>{message.body}</p></li>
      ))}
    </ul>
  );
}

function Popover() {
  const { editor, view } = useApp();
  const t = useT();
  const open = useEditor((state) => state.openComment);
  const comment = useEditor((state) => (state.openComment?.kind === "thread" ? state.doc.comments[state.openComment.id] ?? null : null));
  const box = useRef<HTMLDivElement>(null);
  const anchor: CommentAnchor | null = open?.kind === "draft" ? open.anchor : comment;
  useEffect(() => {
    const element = box.current;
    if (!element || !anchor) return;
    return view.overlay.follow(element, () => {
      const at = anchorPoint(view, anchor);
      if (!at) return;
      const { clientWidth, clientHeight } = view.viewport;
      const right = at.x + 18;
      const x = right + element.offsetWidth < clientWidth - 8 ? right : at.x - element.offsetWidth - 18;
      const left = Math.round(Math.min(Math.max(8, x), Math.max(8, clientWidth - element.offsetWidth - 8)));
      const top = Math.round(Math.min(Math.max(8, at.y - 28), Math.max(8, clientHeight - element.offsetHeight - 8)));
      return () => { element.style.transform = `translate(${left}px, ${top}px)`; };
    });
  }, [anchor, view]);
  if (!open || !anchor) return null;
  const close = () => editor.set({ openComment: null });
  return (
    <div ref={box} className="popover" role="dialog" aria-label={t(comment ? "Comment" : "New comment")} onKeyDown={(event) => {
      if (event.key !== "Escape" || isImeKey(event.nativeEvent)) return;
      event.stopPropagation();
      close();
    }}>
      <header>
        <h2>{t(comment ? "Comment" : "New comment")}</h2>
        {comment && <button type="button" className="button" onClick={() => {
          editor.resolve(comment.id, !comment.resolved);
          if (!comment.resolved) close();
        }}>{t(comment.resolved ? "Reopen" : "Resolve")}</button>}
        {comment && <IconButton icon="trash" label="Delete comment" onClick={() => editor.removeComment(comment.id)} />}
        <IconButton icon="close" label="Close" onClick={close} />
      </header>
      {comment && <Messages comment={comment} />}
      {comment
        ? <Composer key={comment.id} label="Reply" action="Reply" onSubmit={(name, body) => editor.reply(comment.id, name, body)} />
        : <Composer key="draft" label="Write a comment" action="Comment" onSubmit={(name, body) => editor.comment(anchor, name, body)} />}
    </div>
  );
}

export function CommentLayer() {
  const { editor } = useApp();
  const ids = useEditor((state) => visibleComments(state.doc, state.pageId).filter((comment) => !comment.resolved || (state.openComment?.kind === "thread" && state.openComment.id === comment.id)).map((comment) => comment.id), sameList);
  const comments = useEditor((state) => state.doc.comments);
  return (
    <div className="comment-layer">
      {ids.map((id, i) => comments[id] && <Pin key={id} comment={comments[id]} number={i + 1} />)}
      <Popover key={editor.state.openComment?.kind} />
    </div>
  );
}
