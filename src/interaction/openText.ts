import { MAX_TEXT } from "../core/sanitizer.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import type { Replaced } from "../core/history.ts";
import { isSameEdit } from "../core/versions.ts";
import type { Editor } from "../state/editor.ts";
import { LEAVING_MS } from "../storage/sync.ts";

/**
 * The text of a layer while a person types it, on the canvas or in the inspector. Its words go into the document when the editor is
 * closed. If the page is hidden or goes away before that, they go in then, and the editor stays open.
 */
export class OpenText {
  readonly id: string;
  private readonly editor: Editor;
  private readonly now: () => string;
  /** The document when the editor was opened, or when the words last went into it. Whoever has changed the text since did not see newer ones. */
  private start: CanvasDoc;
  /** Whether `start` has words from here. */
  private hasStored = false;
  /** The layer when the editor was opened, or with the text of an agent that the words have replaced since. Escape leads back to its text. */
  private first: LayerNode;
  /** The layer before its name began to follow the words, and the layer with the last name that came from them. */
  private named: { readonly from: LayerNode; readonly last: LayerNode } | null = null;
  /** What the layer held and what the editor showed at first. There is nothing of the person in it. */
  private readonly opened: readonly (string | undefined)[];
  /** The words for which the page last began to go away. A browser says that twice, and both times are for one copy. */
  private leaving: { readonly text: string; readonly at: number; readonly ticket: object } | null = null;

  /** `now` gives the text as the editor shows it. That can differ from the stored one, with one space for two for example. */
  constructor(editor: Editor, id: string, now: () => string) {
    this.editor = editor;
    this.id = id;
    this.now = now;
    this.start = editor.state.doc;
    this.first = this.start.nodes[id]!;
    this.opened = [this.first.text, now()];
    editor.startTyping(this);
  }

  /** Whether it holds words that are not in the document. A copy does not count, because someone can discard it. */
  get isTyped(): boolean {
    return this.isNew(this.now());
  }

  /** Whether the document still has the words that were stored from here. */
  private get isMine(): boolean {
    const [now, mine] = [this.editor.state.doc.nodes[this.id], this.start.nodes[this.id]!];
    return this.hasStored && now?.tag === mine.tag && isSameEdit(now, mine, "text");
  }
  private isFirst(text: string): boolean {
    return this.opened.includes(text);
  }
  private isNew(text: string): boolean {
    return text !== this.editor.state.doc.nodes[this.id]?.text && (this.isMine || !this.isFirst(text));
  }

  /** Stores the words because the page is hidden or goes away. */
  store(isLeaving: boolean): void {
    const text = this.now();
    // As long as the page stays, the person can still shorten a text over the limit, which would be cut, and decide about words that others stand in the way of.
    if (isLeaving || (text.length <= MAX_TEXT && this.editor.canCommitText(this.start, this.id))) {
      const isAgain = this.leaving?.text === text && Date.now() - this.leaving.at < LEAVING_MS;
      if (isLeaving && !isAgain) this.leaving = { text, at: Date.now(), ticket: {} };
      this.put(text, isLeaving ? this.leaving!.ticket : {});
    }
    this.editor.noteTyping();
  }

  close(keep: boolean, text = this.now()): void {
    this.editor.stopTyping(this);
    // A copy that could not be written is needed no more.
    if (!keep || !this.isNew(text)) this.editor.dropDrafts(this);
    // This is a new copy each time. An earlier one can be discarded by now, or so old that it is thrown away soon.
    if (keep) this.put(text, {});
    else this.takeBack();
    this.editor.noteTyping();
  }

  /** A save has put stored words on top of what others had set meanwhile. Escape leads back to that from here on. */
  rebase(replaced: Replaced): void {
    for (const { theirs, fields } of replaced) {
      if (theirs.id !== this.id) continue;
      if (this.hasStored && fields.includes("text")) this.first = theirs;
      if (this.named && fields.includes("name")) this.named = { ...this.named, from: theirs };
    }
  }

  /** Gives back the text and the name from before, if words were stored meanwhile. The notes tell whether someone has written one of them since, also if it is the same. */
  private takeBack(): void {
    const { editor, first, start, named } = this;
    const [now, mine] = [editor.state.doc.nodes[this.id], start.nodes[this.id]!];
    if (!now || now.tag !== mine.tag) return;
    const hasText = this.hasStored && isSameEdit(now, mine, "text");
    const hasName = named !== null && isSameEdit(now, named.last, "name");
    if (!hasText && !hasName) return;
    editor.restoreText(this.id, hasText ? first : null, hasName ? named.from : null);
    this.named = null;
    // If the text is someone else's by now, later words still have to give way to it.
    if (!hasText) return;
    this.start = editor.state.doc;
    this.hasStored = false;
  }

  private put(text: string, ticket: object): void {
    const { editor } = this;
    // The person has typed back to the beginning. That leaves nothing behind, as if nothing had been stored.
    if (this.isFirst(text)) return this.takeBack();
    if (!this.isNew(text)) return;
    const before = editor.state.doc.nodes[this.id];
    if (!editor.commitText(this.start, this.id, text, { ticket, edit: this })) return;
    if (before && before.edits?.text !== this.start.nodes[this.id]!.edits?.text && !isSameEdit(before, this.start.nodes[this.id]!, "text")) this.first = before;
    this.start = editor.state.doc;
    this.hasStored = true;
    const after = this.start.nodes[this.id];
    if (before && after && after.name !== before.name) this.named = { from: this.named && isSameEdit(before, this.named.last, "name") ? this.named.from : before, last: after };
  }
}
