import { IconButton } from "../components/controls.tsx";
import { useT } from "../app/locale.ts";
import { frameOf } from "../core/tree.ts";
import { saveStatusOf } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { innermost } from "./changedLayers.ts";


/** Where the designs are kept, what others changed last, and every version that is still set aside. */
export function SyncStatus() {
  const { editor, view } = useApp();
  const t = useT();
  const storage = useEditor((state) => state.storage);
  const status = useEditor(saveStatusOf);
  const outside = useEditor((state) => state.outside);
  const conflicts = useEditor((state) => state.conflicts);
  const doc = useEditor((state) => state.doc);
  const changed = outside ? innermost(doc, outside.ids) : [];
  const lost = storage?.kind === "memory";
  const bad = lost || status.state === "error";
  const place = storage?.kind === "goat" ? "GOAT Sync" : lost ? t("No storage") : t("This browser");
  const state = lost ? t("Closing this window loses the work") : { saved: storage?.kind === "goat" ? t("Live, all changes stored") : t("All changes stored"), saving: t("Storing changes"), unsaved: t("Waiting to store"), error: t(status.detail ?? "Changes are not stored") }[status.state];
  const show = () => {
    // Changes on several pages are shown one page at a time, the first one now.
    const pageId = frameOf(doc, changed[0]!)?.pageId;
    if (pageId) editor.openPage(pageId);
    editor.select(changed.filter((id) => frameOf(doc, id)?.pageId === pageId).slice(0, 50));
    requestAnimationFrame(() => view.fitSelection());
    editor.set({ outside: null });
  };
  return (
    <footer className="sync" data-testid="sync-status">
      {conflicts.length > 0 && (
        <div className="sync-copies" data-testid="conflict-copies">
          <h3>{t(conflicts.length === 1 ? "{count} conflict copy" : "{count} conflict copies", { count: conflicts.length })}</h3>
          <ul>
            {conflicts.map((notice) => (
              <li key={notice.copyKey}>
                <span title={notice.name}>{notice.name}</span>
                <button type="button" className="text-button" onClick={() => void editor.resolveConflict(notice, "restore")}>{t("Restore copy")}</button>
                <IconButton icon="close" label={t("Discard the copy of {name}", { name: notice.name })} className="is-small" onClick={() => void editor.resolveConflict(notice, "discard")} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {outside && changed.length > 0 && (
        <p className="sync-change" role="status">
          <span>{t("{who} changed {layers}", { who: t(outside.source === "agent" ? "An agent" : "Another window"), layers: t(changed.length === 1 ? "{count} layer" : "{count} layers", { count: changed.length }) })}</span>
          <button type="button" className="text-button" onClick={show}>{t("Show")}</button>
          <IconButton icon="close" label="Dismiss change notice" className="is-small" onClick={() => editor.set({ outside: null })} />
        </p>
      )}
      <p className={`sync-place${bad ? " is-bad" : ""}${status.state === "saved" && !bad ? " is-live" : ""}`}><strong>{place}</strong><span className={status.state === "saved" && !bad ? "sr-only" : undefined}>{state}</span></p>
    </footer>
  );
}
