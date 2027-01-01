import { type Clash, findClash } from "../core/clash.ts";
import { addComment, MAX_MESSAGES, replyToComment, resolveComment } from "../core/comments.ts";
import { createId } from "../core/ids.ts";
import { COMMENT_PREFIX, FRAME_PREFIX } from "../core/records.ts";
import { frameOf, losesPlace } from "../core/tree.ts";
import type { CanvasDoc } from "../core/types.ts";
import { type McpHost, ToolError } from "../mcp/engine.ts";
import type { Editor } from "../state/editor.ts";
import type { DocSync } from "../storage/sync.ts";
import { StoreError } from "../storage/transaction.ts";

/** Answers that can mean that someone else was faster: the layer is gone, cannot hold layers any more, or the ID is taken. */
const OVERTAKEN = new Set(["not_found", "invalid_target", "id_in_use"]);

const REASONS: Readonly<Record<string, string>> = {
  value_too_large: "The artboard would be too large to save",
  quota_exceeded: "The storage is full",
  disk_space_low: "The disk is almost full",
  rate_limited: "There were too many saves in the last minute",
  not_complete: "Unsaved work of the person has to be saved first",
  typing: "A person is typing in this artboard, and someone else has just rearranged it",
};

/** What a tool has made of a document. Nobody else sees it before it is stored. */
interface Draft {
  readonly host: McpHost;
  doc: CanvasDoc;
  label: string;
  changed: readonly string[];
  keys: readonly string[];
  ids: readonly string[];
}

/** The revisions, as they are in `now`, of the artboards in which `after` differs from `before`. null for one that is gone. */
function revisions(now: CanvasDoc, before: CanvasDoc, after: CanvasDoc): Record<string, number | null> {
  const frames = Object.keys({ ...before.frames, ...after.frames }).filter((id) => before.frames[id] && before.frames[id] !== after.frames[id]);
  const comments = Object.values(after.comments).filter((comment) => before.comments[comment.id] !== comment).flatMap(({ frameId }) => (frameId ? [frameId] : []));
  return Object.fromEntries([...frames, ...comments].map((id) => [id, now.frames[id]?.rev ?? null]));
}

/**
 * The open app as the tools see it. A tool that changes something works on a draft of the newest document. The draft becomes
 * the document once the shared storage holds it, and only then the caller hears that it was applied.
 */
export function agentHost(editor: Editor, sync: DocSync, screenshot: McpHost["screenshot"]): McpHost {
  const outside = (): never => {
    throw new Error("Changes run inside exclusive()");
  };
  const live: McpHost = {
    live: true, getDoc: () => editor.state.doc, getPageId: () => editor.state.pageId, getSelection: () => editor.state.selection,
    commit: outside, comment: outside, reply: outside, resolve: outside, screenshot,
  };

  /** `made` holds the IDs that the same call has given to new layers before, by operation. `pin` belongs to the call too. */
  const open = (doc: CanvasDoc, made: Map<string, string>, pin: NonNullable<McpHost["pin"]>): Draft => {
    const counts = new Map<number, number>();
    const draft: Draft = {
      doc, label: "Agent edit", changed: [], keys: [], ids: [],
      host: {
        ...live,
        getDoc: () => draft.doc,
        pin,
        newId(prefix, index, of) {
          const count = counts.get(index) ?? 0;
          if (of === undefined) counts.set(index, count + 1);
          const name = `${index}/${prefix}/${of ?? count}`;
          const id = made.get(name) ?? createId(prefix);
          made.set(name, id);
          return id;
        },
        commit(result, label, uses) {
          Object.assign(draft, { doc: result.doc, label, changed: result.changed.length > 0 ? result.changed : result.frames, keys: uses.frames.map((id) => FRAME_PREFIX + id), ids: uses.ids });
        },
        comment(anchor, author, body) {
          const { doc: next, comment } = addComment(draft.doc, anchor, author, body);
          Object.assign(draft, { doc: next, keys: comment.frameId ? [FRAME_PREFIX + comment.frameId] : [] });
          return comment;
        },
        reply(id, author, body) {
          if (draft.doc.comments[id]!.messages.length >= MAX_MESSAGES) throw new ToolError("thread_full", `The thread has ${MAX_MESSAGES} messages. Start a new one. Nothing was applied`, { commentId: id });
          Object.assign(draft, { doc: replyToComment(draft.doc, id, author, body), keys: [COMMENT_PREFIX + id] });
        },
        resolve(id, resolved) {
          Object.assign(draft, { doc: resolveComment(draft.doc, id, resolved), keys: [COMMENT_PREFIX + id] });
        },
      },
    };
    return draft;
  };

  async function store<T>(work: (on?: McpHost) => Promise<T>, guarded: boolean): Promise<T> {
    // What the caller can have read before this call, with and without the person's unsaved edits.
    const shown = editor.state.doc;
    const stored = sync.storedDoc();
    let made: readonly [before: CanvasDoc, after: CanvasDoc] = [shown, shown];
    const newIds = new Map<string, string>();
    const pin: NonNullable<McpHost["pin"]> = {};

    const conflict = (now: CanvasDoc, { id, name, fields }: Clash) => new ToolError("conflict", fields[0] === "deleted"
      ? `"${name}" was changed or deleted by someone else at the same time. Read it again, then patch. Nothing was applied`
      : `Someone else has just changed "${name}" (${fields.join(", ")}). Read it again, then patch. Nothing was applied`,
    { currentRev: { ...revisions(now, ...made), ...(frameOf(now, id) ? { [frameOf(now, id)!.id]: frameOf(now, id)!.rev } : {}) }, id, fields });

    /** A person's words win over an agent's, also before they are finished. And nobody takes the layer away in which they type. */
    const typed = (now: CanvasDoc): ToolError | null => {
      const id = editor.typing?.id;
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
      return await sync.transact(async (doc, isStored) => {
        // The revisions were right when the change was stored. What the person has done since does not count.
        pin.passed = isStored;
        const draft = open(doc, newIds, pin);
        const value = await work(draft.host).catch(async (error) => Promise.reject(await explain(error, doc)));
        made = [doc, draft.doc];
        // A caller who has named the right revision has seen everything that is stored, but the storage can have refused an edit of the person.
        const clash = findClash([guarded ? sync.storedDoc() : stored, doc], made);
        const problem = clash ? conflict(doc, clash) : typed(doc);
        if (problem) throw problem;
        return {
          value, label: draft.label, doc: draft.doc, keys: draft.keys, ids: draft.ids, fixed: guarded ? draft.keys.map((key) => key.slice(FRAME_PREFIX.length)) : [],
          objection(span) {
            const late = findClash(span, [doc, draft.doc]);
            return late ? conflict(span[1], late) : typed(span[1]);
          },
          publish: (next, step) => editor.land(next, step, draft.changed),
        };
      });
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      const [before, after] = made;
      const currentRev = revisions(editor.state.doc, before, after);
      const reason = error.code ?? error.problem;
      switch (error.problem) {
        case "unconfirmed":
          throw new ToolError("unconfirmed", "The storage has not confirmed the change yet. It may still be saved. Read the artboard before you send the change again", {
            artboards: Object.keys(after.frames).filter((id) => after.frames[id] !== before.frames[id]), newIds: Object.keys({ ...after.nodes, ...after.comments }).filter((id) => !before.nodes[id] && !before.comments[id]).slice(0, 20),
          });
        case "contended":
          throw new ToolError("conflict", "Others kept changing the same artboard while this was being saved. Read it again, then patch. Nothing was applied", { currentRev });
        case "overtaken":
          throw new ToolError("conflict", "Someone else has changed the same artboards while this was being saved. Read them again, then patch. Nothing was applied", { currentRev: { ...currentRev, ...error.revs } });
        case "partly":
          throw new ToolError("partly_saved", "Someone else changed the same artboards at the same moment, so only a part of the change was saved. Read them again before you go on", { saved: error.keys.map((key) => key.slice(key.lastIndexOf("/") + 1)), currentRev });
        default:
          throw new ToolError("not_saved", `${REASONS[reason] ?? (error.problem === "busy" ? "The storage is busy with earlier changes" : "The storage does not answer")}. Nothing was applied. Try again in a moment`, { reason });
      }
    }
  }

  return {
    ...live,
    async exclusive(writes, work, guarded) {
      if (!writes) return work(live);
      const value = await store(work, guarded);
      const { kind, optimistic } = sync.storage;
      if (kind !== "memory" && optimistic) return value;
      return { ...value, warning: kind === "memory" ? "This window has no storage. The change is lost when it closes" : "This host cannot tell two writers apart. A change made elsewhere at the same time can replace this one" };
    },
  };
}
