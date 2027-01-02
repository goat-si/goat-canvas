import { type Clash, findClash, listClash, newUses, type Span } from "../core/clash.ts";
import { addComment, MAX_MESSAGES, replyToComment, resolveComment } from "../core/comments.ts";
import { createId } from "../core/ids.ts";
import { COMMENT_PREFIX, FRAME_PREFIX, INDEX_KEY } from "../core/records.ts";
import { removedTokens, setTokens } from "../core/tokens.ts";
import { frameOf, losesPlace, rootIdOf, sameList } from "../core/tree.ts";
import type { CanvasDoc } from "../core/types.ts";
import { type Guard, type McpHost, ToolError } from "../mcp/engine.ts";
import type { Editor } from "../state/editor.ts";
import { type AgentWrite, type Outcome, Unreadable } from "../storage/agentWrite.ts";
import { Tangled } from "../storage/order.ts";
import type { DocSync } from "../storage/sync.ts";

/**
 * Answers that can mean that someone else was faster: the layer is gone, cannot hold layers any more, the ID is taken, there is one more
 * page, a name fits two layers, or the part of the text that was to be replaced is not there any more.
 */
const OVERTAKEN = new Set(["not_found", "invalid_target", "id_in_use", "invalid_args", "ambiguous", "invalid_op"]);

const REASONS: Readonly<Record<string, string>> = {
  value_too_large: "The artboard would be too large to save",
  quota_exceeded: "The storage is full",
  disk_space_low: "The disk is almost full",
  rate_limited: "There were too many saves in the last minute",
  too_many_tokens: "The old and the new names together would be more than 1,000 design tokens",
};

/** What a tool has made of a document. Nobody else sees it before it is stored. */
interface Draft {
  readonly host: McpHost;
  doc: CanvasDoc;
  label: string;
  changed: readonly string[];
  uses: readonly string[];
}

/** The revisions, as they are in `now`, of the artboards in which `after` differs from `before`. null for one that is gone. */
function revisions(now: CanvasDoc, before: CanvasDoc, after: CanvasDoc): Record<string, number | null> {
  const frames = Object.keys({ ...before.frames, ...after.frames }).filter((id) => before.frames[id] && before.frames[id] !== after.frames[id]);
  const comments = Object.values(after.comments).filter((comment) => before.comments[comment.id] !== comment).flatMap(({ frameId }) => (frameId ? [frameId] : []));
  return Object.fromEntries([...frames, ...comments].map((id) => [id, now.frames[id]?.rev ?? null]));
}

/**
 * The open app as the tools see it. A tool that changes something works on a draft of the newest stored document. The draft is stored
 * artboard by artboard, and the caller hears what has become of each.
 */
export function agentHost(editor: Editor, sync: DocSync, { screenshot, picture }: Pick<McpHost, "screenshot" | "picture">): McpHost {
  const outside = (): never => {
    throw new Error("Changes run inside exclusive()");
  };
  const live: McpHost = {
    live: true, getDoc: () => editor.state.doc, getPageId: () => editor.state.pageId, getSelection: () => editor.state.selection,
    commit: outside, comment: outside, reply: outside, resolve: outside, screenshot, picture, working: editor.working,
  };

  /** `made` holds the IDs that the same call has given to new layers before, by operation. `pin` belongs to the call too. */
  const open = (doc: CanvasDoc, made: Map<string, string>, pin: NonNullable<McpHost["pin"]>): Draft => {
    const counts = new Map<string, number>();
    const draft: Draft = {
      doc, label: "Agent edit", changed: [], uses: [],
      host: {
        ...live,
        getDoc: () => draft.doc,
        pin,
        newId(prefix, index, of) {
          const kind = `${index}/${prefix}/${of ?? ""}`;
          const count = counts.get(kind) ?? 0;
          counts.set(kind, count + 1);
          const name = `${kind}/${count}`;
          const id = made.get(name) ?? createId(prefix);
          made.set(name, id);
          return id;
        },
        commit(result, label, uses) {
          Object.assign(draft, { doc: result.doc, label, changed: result.changed.length > 0 ? result.changed : result.frames, uses: uses.map((id) => FRAME_PREFIX + id) });
        },
        comment(anchor, author, body) {
          const { doc: next, comment } = addComment(draft.doc, anchor, author, body);
          Object.assign(draft, { doc: next, uses: comment.frameId ? [FRAME_PREFIX + comment.frameId] : [] });
          return comment;
        },
        reply(id, author, body) {
          if (draft.doc.comments[id]!.messages.length >= MAX_MESSAGES) throw new ToolError("thread_full", `The thread has ${MAX_MESSAGES} messages. Start a new one. Nothing was applied`, { commentId: id });
          Object.assign(draft, { doc: replyToComment(draft.doc, id, author, body), uses: [COMMENT_PREFIX + id] });
        },
        resolve(id, resolved) {
          Object.assign(draft, { doc: resolveComment(draft.doc, id, resolved), uses: [COMMENT_PREFIX + id] });
        },
      },
    };
    return draft;
  };

  const nameOf = (docs: readonly CanvasDoc[], id: string) => `"${docs.find((doc) => doc.nodes[id])?.nodes[id]!.name ?? id}"`;

  /** Says what has become of a change that is not stored as a whole. */
  function explainOutcome(run: AgentWrite<unknown>, [before, after]: readonly [CanvasDoc, CanvasDoc]): ToolError {
    const now = editor.state.doc;
    const keys = (outcome: Outcome) => [...run.outcomes].filter(([, item]) => item === outcome).map(([key]) => key);
    const frames = [...run.outcomes].filter(([key]) => key.startsWith(FRAME_PREFIX)).map(([key, outcome]) => [key.slice(FRAME_PREFIX.length), outcome] as const);
    const removed = removedTokens(before.tokens, after.tokens);
    const isTokens = removed.length + setTokens(before.tokens, after.tokens).length > 0;
    const pageList = run.outcomes.get(INDEX_KEY);
    // New names are in the list already, and the old ones have to wait for artboards that still use them.
    const isHalf = isTokens && run.listed !== null && pageList !== "stored" && pageList !== "unknown";
    /** Nobody knows whether the new names are there. The artboards have the old ones. */
    const isOpen = isTokens && pageList === "unknown" && run.sent.get(INDEX_KEY)?.isStage === true;
    const list = (outcome: Outcome) => keys(outcome).filter((key) => key !== INDEX_KEY || !isHalf).map((key) => (key === INDEX_KEY ? (isTokens ? "the design tokens" : "the page list") : key.startsWith(COMMENT_PREFIX) ? "the comment" : nameOf([after, before, now], key.slice(FRAME_PREFIX.length)))).join(", ");
    const made = Object.keys(after.nodes).filter((id) => !before.nodes[id]);
    const arrived = new Set(keys("stored").map((key) => key.slice(FRAME_PREFIX.length)));
    const { ids } = (run.change?.value ?? {}) as { ids?: unknown };
    const details = {
      ...(frames.length > 0 ? { artboards: Object.fromEntries(frames) } : {}), ...(pageList ? { [isTokens ? "designTokens" : "pageList"]: isHalf ? "partly_stored" : pageList } : {}),
      currentRev: { ...revisions(now, before, after), ...Object.fromEntries(frames.map(([id]) => [id, now.frames[id]?.rev ?? null])) },
      createdIds: made.filter((id) => arrived.has(rootIdOf(after, id) ?? "") && !made.includes(after.nodes[id]!.parentId ?? "")).slice(0, 50), ...(ids ? { ids } : {}),
    };
    const reason = run.code ?? "busy";
    const why = `${REASONS[reason] ?? (reason === "busy" ? "The storage is busy with earlier changes" : "The storage does not answer")}`;
    const [stored, conflict, unknown, refused, rest] = (["stored", "conflict", "unknown", "refused", "not_tried"] as const).map(list) as [string, string, string, string, string];
    const pagesOf = (doc: CanvasDoc) => doc.pages.map(({ id, name }) => id + name);
    const placeOnly = !isTokens && sameList(pagesOf(before), pagesOf(after)) && pageList !== undefined && pageList !== "stored" && frames.length > 0 && frames.every(([, outcome]) => outcome === "stored");
    const parts = [
      ...(stored ? [`Saved: ${stored}`] : []),
      ...(isHalf ? [`The new token names and values are saved. The old names are still there as well: ${removed.map((name) => "$" + name).join(", ")}. ${conflict || refused || rest ? `Not changed yet: ${[conflict, refused, rest].filter(Boolean).join(", ")}. ` : ""}${pageList === "refused" || refused ? `${why}. ` : ""}Call list_tokens, then finish with a delete for each old name and the new name as replaceWith`] : []),
      ...(conflict && !isHalf ? [`Someone else has changed ${conflict} at the same time, and nothing of your change is in there. Read that again, then patch it`] : []),
      ...(unknown ? [`The storage has not confirmed ${unknown} yet, and it may still be saved. Find out by reading it once more with ${frames.length > 0 ? "read_layers or list_frames" : run.outcomes.has(INDEX_KEY) ? (isTokens ? "list_tokens" : "list_frames") : "comments"}: if your change is there, it was saved. If the answer has a warning, read again a little later. Do not send it again before that`] : []),
      ...(refused && !isHalf ? [`Not saved: ${refused}. ${why}`] : []),
      ...(placeOnly ? [frames.every(([id]) => !after.frames[id]) ? "The artboards are deleted, only the page list still names them. There is nothing left to do"
        : "The artboards are saved, only their place in the page is not. Do not insert them again. Move them if the place matters"]
        : rest && isOpen ? [`Not changed yet: ${rest}. Call list_tokens first. If the new names are there, finish with a delete for each old name and the new name as replaceWith. If not, send the same operations again`]
        : rest && !isHalf ? [`Not tried: ${rest}. You can send exactly the operations for these again${ids ? ", with the IDs from this answer" : ""}`] : []),
    ];
    if (unknown) return new ToolError("unconfirmed", parts.join(". "), details);
    if (stored || isHalf) return new ToolError("partly_saved", `Only a part of the change was saved, and it stays. ${parts.join(". ")}`, details);
    if (conflict) return new ToolError("conflict", "Others kept changing the same artboard while this was being saved. Read it again, then patch. Nothing was applied", details);
    const advice = reason === "value_too_large" ? "Make it smaller first" : reason === "too_many_tokens" ? "Delete tokens that nobody uses first" : REASONS[reason] && reason !== "rate_limited" ? "A person has to make room first" : "Try again in a moment";
    return new ToolError("not_saved", `${why}. Nothing was applied. ${advice}`, { ...details, reason });
  }

  async function store<T>(work: (on?: McpHost) => Promise<T>, guard: Guard): Promise<T> {
    // What the caller can have read before this call, with and without the person's unsaved edits.
    const shown = editor.state.doc;
    const stored = sync.storedDoc();
    // A layer whose first save has no answer yet is known from the screen only.
    const known = { ...stored, nodes: { ...shown.nodes, ...stored.nodes } };
    let made: readonly [before: CanvasDoc, after: CanvasDoc] = [shown, shown];
    const newIds = new Map<string, string>();
    const pin: NonNullable<McpHost["pin"]> = {};
    // What the person does from here on comes on top of the agent's change, and is undone before it.
    let steps = -1;

    const conflict = (now: CanvasDoc, { id, name, fields }: Clash) => new ToolError("conflict", fields[0] === "deleted" && name === "$" + id
      ? `Someone else has begun to use "${name}" at the same time. Read it again, then patch. Nothing was applied`
      : fields[0] === "deleted"
      ? `"${name}" was changed or deleted by someone else at the same time. Read it again, then patch. Nothing was applied`
      : `Someone else has just changed "${name}" (${fields.join(", ")}). Read it again, then patch. Nothing was applied`,
    { currentRev: { ...revisions(now, ...made), ...(frameOf(now, id) ? { [frameOf(now, id)!.id]: frameOf(now, id)!.rev } : {}) }, id, fields });

    /** A person's words win over an agent's, also before they are finished. And nobody takes the layer away in which they type. */
    const typed = (now: CanvasDoc): ToolError | null => {
      const id = editor.openText?.id;
      const [before, after] = made;
      if (!id || !before.nodes[id]) return null;
      const words = editor.typedLayer() === id && before.nodes[id].text !== after.nodes[id]?.text;
      if (!words && !losesPlace(before, after, id)) return null;
      return new ToolError("conflict", `A person is typing in "${before.nodes[id].name}" right now. Wait, read it again, then patch. Nothing was applied`, { currentRev: revisions(now, before, after), id, fields: ["text"] });
    };

    /** An operation that fails now but fitted what the caller could read was overtaken. That is a conflict, not a mistake. */
    const explain = async (error: unknown, now: CanvasDoc): Promise<unknown> => {
      if (!(error instanceof ToolError) || !OVERTAKEN.has(error.code)) return error;
      for (const earlier of [shown, stored]) {
        const draft = open(earlier, new Map(), {});
        const fitted = await work(draft.host).then(() => true, () => false);
        if (!fitted) continue;
        return new ToolError("conflict", `${error.message.replace(/\. Nothing was applied$/, "")}. Someone else has changed this at the same time. Read it again, then patch. Nothing was applied`, { ...error.details, currentRev: revisions(now, earlier, draft.doc) });
      }
      return error;
    };

    try {
      const run = await sync.transact(async (doc) => {
        if (steps < 0) steps = editor.state.history.past.length;
        const draft = open(doc, newIds, pin);
        const value = await work(draft.host).catch(async (error) => Promise.reject(await explain(error, doc)));
        made = [doc, draft.doc];
        // A caller who has named the right revision has seen everything that is stored. Nobody has seen what the person has not stored yet.
        // What was on screen counts as well. The person can have taken something back since then that was not known to be stored.
        const screen = editor.state.doc;
        // A revision stands for its artboard. It says nothing about the names of pages and tokens.
        const find = (theirs: Span, ours: Span) => (guard === null ? findClash(theirs, ours) : listClash(theirs, ours, guard === "tokens"));
        const clash = find([known, doc], made) ?? find([shown, screen], made) ?? findClash([sync.storedDoc(), screen], made);
        // A token that the caller can have read, and that is not stored: a person has just made it, or someone has removed it.
        const all = { ...shown.tokens, ...known.tokens, ...screen.tokens, ...draft.doc.tokens };
        const used = newUses(made, all);
        const missing = used.find((name) => !Object.hasOwn(draft.doc.tokens ?? {}, name));
        const problem = clash ? conflict(doc, clash) : missing ? new ToolError("conflict", `The design token "$${missing}" is not in the storage: it was removed just now, or it is not saved yet. Call list_tokens, then try again. Nothing was applied`, { currentRev: revisions(doc, ...made), token: missing }) : typed(doc);
        if (problem) throw problem;
        return { value, label: draft.label, doc: draft.doc, uses: used.length > 0 ? [...draft.uses, INDEX_KEY] : draft.uses, changed: draft.changed, publish: (step, changed, earlier) => editor.land(step, steps, changed, earlier) };
      });
      if (!run.isWhole || !run.change) throw explainOutcome(run, made);
      const artboards = Object.fromEntries([...run.outcomes].filter(([key]) => key.startsWith(FRAME_PREFIX)).map(([key, outcome]) => [key.slice(FRAME_PREFIX.length), outcome]));
      const { frames } = run.change.doc;
      const rev = Object.fromEntries(Object.keys(artboards).filter((id) => frames[id]).map((id) => [id, frames[id]!.rev]));
      const value = Object.keys(artboards).length === 0 ? run.change.value : { ...run.change.value, rev, artboards };
      const problems: string[] = [];
      if (run.gone.size > 0) problems.push(`someone else has removed ${[...run.gone].map((name) => `the design token "$${name}"`).join(" and ")} at the same time. Call list_tokens, then give the layers another one`);
      if (run.cut.size > 0) {
        const names = [...run.cut].map((key) => nameOf([editor.state.doc, run.change!.doc], key.slice(FRAME_PREFIX.length))).join(", ");
        problems.push(`someone else has put something into ${names} at the same time that needs what you have deleted: a link, an instance or a design token. Read that again and repair it`);
      }
      if (!run.isChecked) problems.push("the storage did not answer when this looked whether someone else has changed something at the same time that does not fit together with it. Read it again");
      return problems.length === 0 ? value : { ...value, warning: "All of it is saved. But " + problems.join(". Also, ") };
    } catch (error) {
      if (error instanceof Unreadable) {
        throw new ToolError("not_saved", `The artboard ${error.frameId} cannot be read at the moment, for example because an image of it is missing, and it uses ${error.tokens.map((name) => "$" + name).join(" or ")}. Without that it would lose what it shows. Nothing was applied. Try again in a moment, or keep the token`, { reason: "unreadable", frameId: error.frameId });
      }
      if (error instanceof Tangled) {
        const names = error.frames.map((id) => nameOf([editor.state.doc], id)).join(", ");
        throw new ToolError("split_needed", `These artboards need each other: ${names}. Each artboard is saved on its own, and in between the document would not fit together. Nothing was applied. ${error.advice}`, { artboards: error.frames });
      }
      if (!(error instanceof ToolError) || !error.details?.currentRev) throw error;
      // The caller reads the screen next, so these are the revisions that count. Only where a person is typing the screen is behind.
      const currentRev = Object.fromEntries(Object.entries(error.details.currentRev).map(([id, rev]) => [id, sync.isBehind(id) ? rev : editor.state.doc.frames[id]?.rev ?? null]));
      throw new ToolError(error.code, error.message, { ...error.details, currentRev });
    }
  }

  return {
    ...live,
    async exclusive(writes, work, guard) {
      if (!writes) {
        const open = await sync.catchUp();
        if (open.length === 0) return work(live);
        const note = "The storage has not confirmed an earlier change yet. If it is missing here, it can still have been saved. Read again a little later before you send it again";
        const unconfirmed = open.map((key) => (key === INDEX_KEY ? "page list" : key.slice((key.startsWith(COMMENT_PREFIX) ? COMMENT_PREFIX : FRAME_PREFIX).length)));
        const value = await work(live).catch((error: unknown) => Promise.reject(error instanceof ToolError && error.code === "not_found" ? new ToolError(error.code, `${error.message}. ${note}`, { ...error.details, unconfirmed }) : error));
        return { ...value, warning: note, unconfirmed };
      }
      const value = await store(work, guard);
      const earlier = (value as { warning?: string }).warning;
      const { kind, optimistic } = sync.storage;
      if (kind !== "memory" && optimistic) return value;
      return { ...value, warning: (earlier ? earlier + ". " : "") + (kind === "memory" ? "This window has no storage. The change is lost when it closes" : "This host cannot tell two writers apart. A change made elsewhere at the same time can replace this one") };
    },
  };
}
