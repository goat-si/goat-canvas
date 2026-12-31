import { isImeKey } from "../interaction/ime.ts";
import { visibleComments } from "../core/comments.ts";
import { useState } from "react";
import { useT } from "../app/locale.ts";
import { Messages } from "../components/CommentLayer.tsx";
import { SheetGrip } from "../components/SheetGrip.tsx";
import type { RightTab } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { CodePanel } from "./CodePanel.tsx";
import { Inspector } from "./Inspector.tsx";

function CommentsTab() {
  const { editor, view } = useApp();
  const t = useT();
  const doc = useEditor((state) => state.doc);
  const pageId = useEditor((state) => state.pageId);
  const openId = useEditor((state) => (state.openComment?.kind === "thread" ? state.openComment.id : null));
  const [showResolved, setShowResolved] = useState(false);
  const all = visibleComments(doc, pageId);
  const shown = all.filter((comment) => showResolved || !comment.resolved);
  const resolved = all.filter((comment) => comment.resolved).length;
  return (
    <div className="comments-tab">
      {resolved > 0 && <label className="check"><input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.target.checked)} />{t("Show {count} resolved", { count: resolved })}</label>}
      {shown.length === 0 && (
        <div className="empty">
          <p>{all.length > 0 ? t("Every comment on this page is resolved.") : t("No comments on this page yet.")}</p>
          <button type="button" className="button" onClick={() => editor.set({ tool: "comment" })}>{t("Place a comment")}</button>
        </div>
      )}
      <ul className="threads">
        {shown.map((comment) => (
          <li key={comment.id} className={comment.resolved ? "is-resolved" : ""}>
            <button type="button" className="thread" aria-pressed={openId === comment.id} onClick={() => {
              editor.set({ openComment: { kind: "thread", id: comment.id }, selection: comment.nodeId && doc.nodes[comment.nodeId] ? [comment.nodeId] : [] });
              if (comment.nodeId) view.reveal(comment.nodeId);
            }}>
              <span className="thread-place">{(comment.nodeId && doc.nodes[comment.nodeId]?.name) || (comment.frameId && doc.nodes[comment.frameId]?.name) || "Canvas"}</span>
              <Messages comment={comment} />
            </button>
            <button type="button" className="button" onClick={() => editor.resolve(comment.id, !comment.resolved)}>{t(comment.resolved ? "Reopen" : "Resolve")}</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const TABS: readonly (readonly [RightTab, string])[] = [["design", "Design"], ["code", "Code"], ["comments", "Comments"]];

export function RightPanel() {
  const { editor } = useApp();
  const t = useT();
  const tab = useEditor((state) => state.rightTab);
  const open = useEditor((state) => visibleComments(state.doc, state.pageId).filter((comment) => !comment.resolved).length);
  return (
    <aside className="panel is-right" aria-label={t("Properties")}>
      <SheetGrip side="right" />
      <div className="tabs" role="tablist" onKeyDown={(event) => {
        if (isImeKey(event.nativeEvent)) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const at = TABS.findIndex(([id]) => id === tab) + (event.key === "ArrowRight" ? 1 : -1);
        const [next] = TABS[(at + TABS.length) % TABS.length]!;
        editor.set({ rightTab: next });
        event.currentTarget.querySelector<HTMLElement>(`#tab-${next}`)?.focus();
      }}>
        {TABS.map(([id, name]) => (
          <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls="right-body" tabIndex={tab === id ? 0 : -1} onClick={() => editor.set({ rightTab: id })}>{t(name)}{id === "comments" && open > 0 && <span className="count">{open}</span>}</button>
        ))}
      </div>
      <div className="panel-body" id="right-body" role="tabpanel" aria-labelledby={`tab-${tab}`}>{tab === "design" ? <Inspector /> : tab === "code" ? <CodePanel /> : <CommentsTab />}</div>
    </aside>
  );
}
