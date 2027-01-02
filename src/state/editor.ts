import { WorkingMarks } from "./working.ts";
import type { OpenText } from "../interaction/openText.ts";
import type { PaletteId } from "../styles/goat2Palettes.ts";
import { readTheme, type Theme } from "../app/preferences.ts";
import { addComment, type CommentAnchor, deleteComment, replyToComment, resolveComment } from "../core/comments.ts";
import { diffDocs, EMPTY_HISTORY, type History, type HistoryEntry, rebaseHistory, record, replay, type Replaced, step } from "../core/history.ts";
import { addPage, createDoc, deletePage, renameDoc, renamePage } from "../core/pages.ts";
import { applyLayerPatches, PatchError, settle } from "../core/patch.ts";
import { dismissConflictCopy, listConflictCopies, restoreConflictCopy } from "../storage/conflicts.ts";
import { withTimeout } from "../storage/conflictCopies.ts";
import { errorCode } from "../storage/types.ts";
import { isAgents, isSameEdit, withOverrides } from "../core/versions.ts";
import { drawingRoot, losesPlace, rootIdOf, shallowEqual } from "../core/tree.ts";
import { checkTokenLimit, sanitizeTokens, type TokenMap } from "../core/tokens.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp, PatchResult } from "../core/types.ts";
import type { WheelMode } from "../renderer/camera.ts";
import type { CanvasStorage } from "../storage/types.ts";
import type { ConflictNotice, DocSync, SaveStatus } from "../storage/sync.ts";

export type Tool = "select" | "hand" | "frame" | "box" | "text" | "comment";
export type RightTab = "design" | "code" | "comments";
export type Modal = "palette" | "import" | "templates" | "present" | "shortcuts";
export type PanelSide = "left" | "right";
export type SheetStage = "peek" | "half" | "expanded";
/** Under this width the panels take turns, because two of them would leave no canvas. */
export const NARROW = 860;
/** Up to this width a panel is a sheet under the canvas. The style sheets use the same number. */
export const SHEET = 720;

/** The newest change that did not come from this window. */
export interface OutsideChange {
  readonly source: "agent" | "remote";
  readonly ids: readonly string[];
}
export interface Toast {
  readonly id: number;
  readonly text: string;
  readonly detail?: string;
  readonly tone: "info" | "error";
  readonly action?: { readonly label: string; run(): void };
}
export type OpenComment = { readonly kind: "thread"; readonly id: string } | { readonly kind: "draft"; readonly anchor: CommentAnchor };
export interface TextDialog {
  readonly title: string;
  readonly note: string;
  readonly text?: string;
  readonly image?: string;
}

/** `failed` means that stored work could not be read. Nothing is written then, so nothing can be lost. */
export type Phase = { readonly name: "loading" } | { readonly name: "ready" } | { readonly name: "failed"; readonly detail: string };

interface PendingDraft {
  readonly ticket: object;
  /** The open text editor that it comes from. Its later words make an earlier draft needless. */
  readonly edit?: object;
  readonly doc: CanvasDoc;
  readonly id: string;
  readonly text: string;
  readonly error?: string;
}

const DRAFT_RETRY_MS = 5000;
const UNSAVED: SaveStatus = { state: "unsaved" };
const KEEPING_TEXT: SaveStatus = { state: "saving" };
const TEXT_NOT_SAVED: SaveStatus = { state: "error", detail: "Text not saved." };

/** What the window says about saving. Words that are only in an open text editor, or that no copy could take yet, are not saved. */
export const saveStatusOf = ({ status, typed, drafts }: Pick<EditorState, "status" | "typed" | "drafts">): SaveStatus => {
  if (status.state === "error") return status;
  if (drafts.some(({ error }) => error)) return TEXT_NOT_SAVED;
  if (typed) return UNSAVED;
  return drafts.length > 0 ? KEEPING_TEXT : status;
};

export interface EditorState {
  readonly drafts: readonly PendingDraft[];
  readonly phase: Phase;
  readonly doc: CanvasDoc;
  readonly pageId: string;
  readonly selection: readonly string[];
  readonly editingId: string | null;
  /** The layer whose text is open, on the canvas or in the inspector. */
  readonly typingId: string | null;
  /** An open text editor holds words that are not in the document. */
  readonly typed: boolean;
  readonly tool: Tool;
  readonly history: History;
  readonly status: SaveStatus;
  readonly storage: Pick<CanvasStorage, "kind" | "optimistic"> | null;
  readonly conflicts: readonly ConflictNotice[];
  readonly toasts: readonly Toast[];
  readonly openComment: OpenComment | null;
  readonly rightTab: RightTab;
  readonly leftOpen: boolean;
  readonly rightOpen: boolean;
  readonly sheetStage: SheetStage;
  readonly dotGrid: boolean;
  readonly wheelMode: WheelMode;
  readonly theme: Theme;
  readonly palette: PaletteId;
  readonly dialog: TextDialog | null;
  readonly modal: Modal | null;
  readonly outside: OutsideChange | null;
}

export type ChangeSource = "person" | "agent" | "remote";

/** The one store of the app. Panels read it through `useEditor`. The canvas and the gestures use it directly. */
export class Editor {
  state: EditorState;
  /** Called after each document change, with the layers it touched. */
  onDocChange: (source: ChangeSource) => void = () => {};
  /** Points out layers that an agent or another window changed. */
  onPulse: (ids: readonly string[]) => void = () => {};
  readonly working = new WorkingMarks();
  sync: DocSync | null = null;
  /** The text editor that a person has open, on the canvas or in the inspector. */
  openText: OpenText | null = null;
  private readonly recovering = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private toastId = 0;
  /** The panels of a wide window, for when a narrow one gets wide again. */
  private wide = { leftOpen: true, rightOpen: true };
  /** The panels that Cmd+\ closed. */
  private cleared: { readonly leftOpen: boolean; readonly rightOpen: boolean } | null = null;

  constructor(doc: CanvasDoc = createDoc()) {
    const wide = typeof innerWidth === "number" ? innerWidth : 1440;
    this.state = {
      phase: { name: "loading" }, doc, pageId: doc.pages[0]!.id, selection: [], editingId: null, typingId: null, typed: false, tool: "select", history: EMPTY_HISTORY, status: { state: "saved" }, storage: null,
      drafts: [], conflicts: [], toasts: [], openComment: null, rightTab: "design", leftOpen: wide >= 1100, rightOpen: wide >= NARROW, sheetStage: "half", wheelMode: "auto", dotGrid: false,
      palette: "stock", theme: typeof document === "undefined" ? "system" : readTheme(), dialog: null, modal: null, outside: null,
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  set(change: Partial<EditorState>): void {
    const keys = Object.keys(change) as (keyof EditorState)[];
    if (keys.every((key) => Object.is(change[key], this.state[key]))) return;
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener();
  }

  /** Swaps the document and drops references to layers and pages that no longer exist. */
  private setDoc(doc: CanvasDoc, source: ChangeSource, change: Partial<EditorState> = {}): void {
    const pageId = change.pageId ?? this.state.pageId;
    const page = doc.pages.find((item) => item.id === pageId) ?? doc.pages[0]!;
    const selection = (change.selection ?? this.state.selection).filter((id) => {
      const root = doc.nodes[id] ? rootIdOf(doc, id) : null;
      return root && doc.frames[root]!.pageId === page.id;
    });
    const same = selection.length === this.state.selection.length && selection.every((id, i) => id === this.state.selection[i]);
    const { editingId, openComment } = this.state;
    this.set({
      ...change, doc, pageId: page.id, selection: same ? this.state.selection : selection,
      editingId: editingId && doc.nodes[editingId] ? editingId : null,
      openComment: openComment?.kind === "thread" && !doc.comments[openComment.id] ? null : change.openComment !== undefined ? change.openComment : openComment,
    });
    this.onDocChange(source);
    this.noteTyping();
  }

  load(doc: CanvasDoc): void {
    this.setDoc(doc, "remote", { pageId: doc.pages[0]!.id, selection: [], history: EMPTY_HISTORY, phase: { name: "ready" } });
  }

  adopt(doc: CanvasDoc, changed: readonly string[], replaced?: Replaced): void {
    if (replaced) this.openText?.rebase(replaced);
    this.setDoc(doc, "remote", replaced ? { history: rebaseHistory(this.state.history, replaced, doc) } : {});
    if (changed.length === 0) return;
    this.onPulse(changed);
    this.set({ outside: { source: "remote", ids: changed } });
  }

  /** One batch, one undo step. Throws PatchError like the engine does. */
  patch(ops: readonly LayerPatchOp[], label: string, source: ChangeSource = "person", select?: (result: PatchResult) => readonly string[]): PatchResult {
    const result = applyLayerPatches(this.state.doc, ops);
    this.commitPatch(result, label, source, select);
    return result;
  }

  commitPatch(result: PatchResult, label: string, source: ChangeSource, select?: (result: PatchResult) => readonly string[]): void {
    const { doc, history } = this.state;
    if (result.doc !== doc) {
      this.setDoc(result.doc, source, { history: record(history, diffDocs(doc, result.doc, label)), ...(select ? { selection: select(result) } : {}) });
      if (source === "agent") {
        const ids = result.changed.length > 0 ? result.changed : result.frames;
        this.onPulse(ids);
        this.set({ outside: { source, ids } });
      }
    }
  }

  /**
   * Notes an agent's change that is stored and shown now as one undo step. It was made after the first `at` steps of the history. `earlier`
   * is the step of a part of the same change, which this one replaces.
   */
  land(step: HistoryEntry, at: number, ids: readonly string[], earlier: HistoryEntry | null = null): void {
    const { past, future } = this.state.history;
    if (earlier && past.includes(earlier)) this.set({ history: { past: past.map((item) => (item === earlier ? step : item)), future } });
    else {
      const { past: noted } = record({ past: past.slice(0, at), future: [] }, step);
      this.set({ history: { past: [...noted, ...past.slice(at)], future: [] } });
    }
    if (ids.length === 0) return;
    this.onPulse(ids);
    this.set({ outside: { source: "agent", ids } });
  }

  startTyping(open: OpenText): void {
    this.openText = open;
    this.set({ typingId: open.id });
    this.noteTyping();
  }
  /** Call it before the words go into the document. Changes that had to wait come in right after them. */
  stopTyping(open: OpenText): void {
    if (this.openText !== open) return;
    this.openText = null;
    this.set({ typingId: null, typed: false });
    this.sync?.resume();
  }
  /** Call it after each key, and after each change of the document, because agents and other windows go on working. */
  noteTyping(): void {
    this.set({ typed: this.openText?.isTyped ?? false });
  }
  /** The layer with words of a person that are not in the document yet. */
  typedLayer(): string | null {
    return this.openText?.isTyped ? this.openText.id : null;
  }
  /** Tells whether a document would take the place away in which a person is typing. null if nobody is typing. */
  typingGuard(): ((next: CanvasDoc) => boolean) | null {
    const { openText, state: { doc } } = this;
    return openText && ((next) => losesPlace(doc, next, openText.id));
  }

  /** Commits token and layer changes as one immutable, undoable transaction. */
  editTokens(tokens: TokenMap | undefined, label: string, nodes: Readonly<Record<string, LayerNode>> = this.state.doc.nodes, expected: TokenMap | undefined = this.state.doc.tokens): boolean {
    if (this.state.doc.tokens !== expected) {
      this.toast("Tokens changed elsewhere", { detail: "Review the current values before saving this edit", tone: "error" });
      return false;
    }
    checkTokenLimit(tokens);
    const dropped: string[] = [];
    const clean = sanitizeTokens(tokens, dropped);
    if (dropped.length) throw new Error(dropped[0]);
    const nextTokens = Object.keys(clean).length > 0 ? clean : undefined;
    const { doc } = this.state;
    if (shallowEqual(clean, doc.tokens ?? {}) && nodes === doc.nodes) return true;
    const edited = { ...doc, nodes, tokens: nextTokens };
    const next = nodes === doc.nodes ? edited : settle(doc, edited).doc;
    this.setDoc(next, "person", { history: record(this.state.history, diffDocs(this.state.doc, next, label)) });
    return true;
  }

  /** `patch` for a person: problems become a message instead of an exception. */
  edit(ops: readonly LayerPatchOp[], label: string, select?: (result: PatchResult) => readonly string[]): PatchResult | null {
    if (ops.length === 0) return null;
    try {
      const result = this.patch(ops, label, "person", select);
      this.reportDropped(result.dropped);
      return result;
    } catch (error) {
      if (!(error instanceof PatchError)) throw error;
      this.toast("That change is not possible", { detail: error.message.replace(/^op \d+: /, ""), tone: "error" });
      return null;
    }
  }

  reportDropped(dropped: readonly string[]): void {
    if (dropped.length === 0) return;
    const more = dropped.length > 3 ? ` and ${dropped.length - 3} more` : "";
    this.toast(dropped.length === 1 ? "One item was removed for safety" : `${dropped.length} items were removed for safety`, { detail: dropped.slice(0, 3).join(". ") + more });
  }

  undo(): void {
    this.travel("back");
  }
  redo(): void {
    this.travel("forward");
  }
  private travel(direction: "back" | "forward"): void {
    const moved = step(this.state.doc, this.state.history, direction);
    if (!moved) return;
    if (moved.result.doc) {
      this.setDoc(moved.result.doc, "person", { history: moved.history });
      return;
    }
    this.set({ history: moved.history });
    this.toast(`${direction === "back" ? "Undo" : "Redo"} of "${moved.label}" was skipped`, { detail: moved.result.reason });
  }

  select(ids: readonly string[]): void {
    const { doc, selection } = this.state;
    const next = [...new Set(ids.map((id) => drawingRoot(doc, id)))];
    if (next.length === selection.length && next.every((id, i) => id === selection[i])) return;
    this.set({ selection: next });
  }

  togglePanel(side: PanelSide): void {
    const { leftOpen, rightOpen } = this.state;
    const alone = innerWidth < NARROW;
    this.cleared = null;
    if (side === "left") {
      const opening = !leftOpen;
      this.set({ leftOpen: opening, ...(alone ? { rightOpen: false } : {}), ...(opening ? { sheetStage: "half" } : {}) });
    } else {
      const opening = !rightOpen;
      this.set({ rightOpen: opening, ...(alone ? { leftOpen: false } : {}), ...(opening ? { sheetStage: "half" } : {}) });
    }
  }
  setSheetStage(sheetStage: SheetStage): void {
    this.set({ sheetStage });
  }
  collapseSheetToPeek(): void {
    const { leftOpen, rightOpen, sheetStage } = this.state;
    if (innerWidth <= SHEET && (leftOpen || rightOpen) && sheetStage !== "peek") {
      this.set({ sheetStage: "peek" });
    }
  }
  /** Clears the view for the canvas, and brings the same panels back. */
  togglePanels(): void {
    const { leftOpen, rightOpen } = this.state;
    if (leftOpen || rightOpen) {
      this.cleared = { leftOpen, rightOpen };
      this.set({ leftOpen: false, rightOpen: false });
      return;
    }
    const { leftOpen: left, rightOpen: right } = this.cleared ?? { leftOpen: true, rightOpen: true };
    this.cleared = null;
    this.set({ leftOpen: left && !(right && innerWidth < NARROW), rightOpen: right });
  }
  /** A dock that gets narrow shows the canvas first. When it is wide again, the panels return. */
  fitPanels(narrow: boolean): void {
    const { leftOpen, rightOpen } = this.state;
    if (narrow) {
      // Panels that Cmd+\ has cleared away are still the ones to return.
      this.wide = this.cleared ?? { leftOpen, rightOpen };
      this.cleared = null;
      this.set({ leftOpen: false, rightOpen: false });
      return;
    }
    this.cleared = null;
    this.set(this.wide);
  }
  openRight(rightTab: RightTab): void {
    this.cleared = null;
    const opening = !this.state.rightOpen;
    this.set({ rightTab, rightOpen: true, ...(innerWidth < NARROW ? { leftOpen: false } : {}), ...(opening ? { sheetStage: "half" } : {}) });
  }

  renameDoc(name: string): void {
    this.changePages(renameDoc(this.state.doc, name), "Rename document");
  }

  openPage(pageId: string): void {
    if (pageId !== this.state.pageId) this.set({ pageId, selection: [], editingId: null, openComment: null });
  }

  private changePages(next: CanvasDoc, label: string, change: Partial<EditorState> = {}): void {
    if (next === this.state.doc) return;
    this.setDoc(next, "person", { history: record(this.state.history, diffDocs(this.state.doc, next, label)), ...change });
  }
  addPage(): void {
    const { doc, pageId } = addPage(this.state.doc);
    this.changePages(doc, "Add page", { pageId, selection: [], openComment: null });
  }
  renamePage(pageId: string, name: string): void {
    this.changePages(renamePage(this.state.doc, pageId, name), "Rename page");
  }
  /** Copies a page with its artboards and opens the copy, which stands right after the original. */
  duplicatePage(pageId: string): void {
    const source = this.state.doc.pages.find((page) => page.id === pageId);
    if (!source) return;
    const added = addPage(this.state.doc, `${source.name} copy`);
    const copied = applyLayerPatches(added.doc, source.frameIds.map((nodeId) => ({ op: "duplicate", nodeId, parentId: added.pageId }) as const));
    // On another page the artboards need no " copy" in their names.
    const named = applyLayerPatches(copied.doc, copied.created.map((nodeId, i) => ({ op: "rename", nodeId, name: added.doc.nodes[source.frameIds[i]!]!.name }) as const)).doc;
    const page = named.pages.find((item) => item.id === added.pageId)!;
    const pages = named.pages.filter((item) => item !== page);
    pages.splice(pages.findIndex((item) => item.id === pageId) + 1, 0, page);
    this.changePages({ ...named, pages }, "Duplicate page", { pageId: page.id, selection: [], openComment: null });
  }
  deletePage(pageId: string): void {
    this.changePages(deletePage(this.state.doc, pageId), "Delete page");
  }

  comment(anchor: CommentAnchor, author: string, body: string, source: ChangeSource = "person") {
    const { doc, comment } = addComment(this.state.doc, anchor, author, body);
    this.setDoc(doc, source, source === "person" ? { openComment: { kind: "thread", id: comment.id } } : {});
    return comment;
  }
  reply(id: string, author: string, body: string, source: ChangeSource = "person"): void {
    this.setDoc(replyToComment(this.state.doc, id, author, body), source);
  }
  resolve(id: string, resolved: boolean, source: ChangeSource = "person"): void {
    this.setDoc(resolveComment(this.state.doc, id, resolved), source);
  }
  /** Deletes a thread. Comments are outside the undo history, so the message itself offers the way back. */
  removeComment(id: string): void {
    const comment = this.state.doc.comments[id];
    if (!comment) return;
    this.setDoc(deleteComment(this.state.doc, id), "person");
    const run = () => this.setDoc({ ...this.state.doc, comments: { ...this.state.doc.comments, [id]: comment } }, "person");
    this.toast("Comment deleted", { action: { label: "Undo", run } });
  }

  toast(text: string, options: { detail?: string; tone?: Toast["tone"]; action?: Toast["action"] } = {}): void {
    this.toastId += 1;
    const toast: Toast = { id: this.toastId, text, tone: options.tone ?? "info", ...(options.detail ? { detail: options.detail } : {}), ...(options.action ? { action: options.action } : {}) };
    this.set({ toasts: [...this.state.toasts.slice(-2), toast] });
    setTimeout(() => this.dismiss(toast.id), options.detail || options.action || options.tone === "error" ? 7000 : 3000);
  }
  dismiss(id: number): void {
    if (this.state.toasts.some((toast) => toast.id === id)) this.set({ toasts: this.state.toasts.filter((toast) => toast.id !== id) });
  }

  addConflict(notice: ConflictNotice): void {
    this.set({ conflicts: [...this.state.conflicts.filter((item) => item.copyKey !== notice.copyKey), notice] });
  }
  /** Whether finished words can go into the document. They replace what an agent has set since `start`, and give way to another person. */
  canCommitText(start: CanvasDoc, id: string): boolean {
    const [before, current] = [start.nodes[id]!, this.state.doc.nodes[id]];
    if (current?.text === undefined || current.children.length > 0) return false;
    if (current.edits?.text !== before.edits?.text) return isAgents(current, "text") || isSameEdit(current, before, "text");
    // Without a new note the text follows from the component, or another program has written it.
    return current.text === before.text || ((current.instanceOf ?? current.sourceId) !== undefined && !current.overrides?.includes("text"));
  }
  /**
   * Puts finished words into the document. Undo leads back to the text of an agent that they have replaced. If they cannot go there, they
   * are kept in a copy of the artboard, and the answer is false.
   */
  commitText(start: CanvasDoc, id: string, text: string, { ticket = {}, edit }: { ticket?: object; edit?: object } = {}): boolean {
    if (this.canCommitText(start, id) && this.edit([{ op: "update_text", nodeId: id, text }], "Edit text")) return true;
    void this.saveDraft({ doc: start, id, text, ticket, ...(edit ? { edit } : {}) });
    return false;
  }

  /** Gives a layer back the text of `first` and the name of `named`, or leaves what is null. An instance goes on following its component then. */
  restoreText(id: string, first: LayerNode | null, named: LayerNode | null): void {
    const { doc, history } = this.state;
    const now = doc.nodes[id]!;
    const { text, ...rest } = now;
    const old = first ? first.text : text;
    const overrides = (now.overrides ?? []).filter((field) => (field === "text" ? !first || first.overrides?.includes("text") : field !== "name" || !named || named.overrides?.includes("name")));
    const back = withOverrides({ ...rest, ...(old === undefined ? {} : { text: old }), name: named?.name ?? now.name }, overrides);
    const { doc: next } = replay(doc, { label: "Edit text", nodes: new Map([[id, [back, now]]]), frames: new Map(), pages: null, tokens: null }, "back");
    if (next) this.setDoc(next, "person", { history: record(history, diffDocs(doc, next, "Edit text")) });
  }

  /** Forgets words that could not be put into a copy. */
  dropDrafts(edit: object): void {
    if (this.state.drafts.some((item) => item.edit === edit)) this.set({ drafts: this.state.drafts.filter((item) => item.edit !== edit) });
  }

  /** Keeps the words in a copy. If the storage does not take it, this is tried again until it does. */
  async saveDraft(draft: PendingDraft, isRetry = false): Promise<void> {
    // The buttons stay where they are while the window tries again by itself.
    const pending = isRetry ? draft : { ...draft, error: undefined };
    // An earlier version of the same edit must not be tried again after a later one.
    this.set({ drafts: [...this.state.drafts.filter((item) => item !== draft && (!draft.edit || item.edit !== draft.edit)), pending] });
    try {
      if (!this.sync) throw new Error("Storage is unavailable");
      const result = applyLayerPatches(draft.doc, [{ op: "update_text", nodeId: draft.id, text: draft.text }]);
      if (result.doc.nodes[draft.id]?.text !== draft.text) throw new Error("Copy your text before closing this window");
      await this.sync.saveDraft(result.doc, draft.id, draft.ticket);
      this.set({ drafts: this.state.drafts.filter((item) => item !== pending) });
    } catch (error) {
      const failed = { ...draft, error: error instanceof Error ? error.message : "Storage is unavailable" };
      this.set({ drafts: this.state.drafts.map((item) => item === pending ? failed : item) });
      setTimeout(() => void (this.state.drafts.includes(failed) && this.saveDraft(failed, true)), DRAFT_RETRY_MS);
    }
  }

  async discoverConflicts(): Promise<void> {
    if (!this.sync) return;
    try {
      const copies = await withTimeout(listConflictCopies(this.sync.storage, undefined, this.state.doc));
      for (const { copyKey, frameId, name, copyRev } of copies) {
        if (frameId && name && !this.state.conflicts.some((item) => item.copyKey === copyKey)) this.addConflict({ copyKey, frameId, name, copyRev });
      }
    } catch {
      this.toast("Could not check saved copies", { tone: "error", action: { label: "Retry", run: () => void this.discoverConflicts() } });
    }
  }

  async resolveConflict({ copyKey, copyRev }: ConflictNotice, action: "restore" | "discard"): Promise<void> {
    const sync = this.sync;
    if (!sync || this.recovering.has(copyKey) || !this.state.conflicts.some((item) => item.copyKey === copyKey)) return;
    this.recovering.add(copyKey);
    try {
      if (action === "restore") {
        const before = this.state.doc;
        const result = await withTimeout(restoreConflictCopy(sync.storage, before, copyKey, { dismiss: false }));
        if (before !== this.state.doc) throw new Error("The canvas changed. Try again");
        const { doc, frameId } = result;
        this.changePages(doc, "Restore version", { pageId: doc.frames[frameId]!.pageId, selection: [frameId] });
        await sync.finishRestore(result);
      } else {
        // Another window can have taken the same copy for its own edits. Then it stays there, and only the notice goes away here.
        await withTimeout(copyRev === undefined ? Promise.resolve(false) : dismissConflictCopy(sync.storage, copyKey, copyRev)).catch((error) => {
          if (errorCode(error) !== "conflict") throw error;
        });
      }
      this.set({ conflicts: this.state.conflicts.filter((item) => item.copyKey !== copyKey) });
    } catch (error) {
      this.toast("Could not finish conflict recovery", { detail: error instanceof Error ? error.message : undefined, tone: "error" });
    } finally {
      this.recovering.delete(copyKey);
    }
  }
}
