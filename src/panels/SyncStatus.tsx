import { IconButton } from "../components/controls.tsx";
import { useT } from "../app/locale.ts";
import { saveStatusOf } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { useOutsideChange } from "./outsideChange.ts";

/** Where the designs are kept, what others changed last, and every version that is still set aside. */
export function SyncStatus() {
  const { editor } = useApp();
  const t = useT();
  const storage = useEditor((state) => state.storage);
  const status = useEditor(saveStatusOf);
  const conflicts = useEditor((state) => state.conflicts);
  const change = useOutsideChange();
  const lost = storage?.kind === "memory";
  const bad = lost || status.state === "error";
  const place = storage?.kind === "goat" ? "GOAT Sync" : lost ? t("No storage") : t("This browser");
  const state = lost ? t("Closing this window loses the work") : { saved: storage?.kind === "goat" ? t("Live, all changes stored") : t("All changes stored"), saving: t("Storing changes"), unsaved: t("Waiting to store"), error: status.detail ?? t("Changes are not stored") }[status.state];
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
      {change && (
        <p className="sync-change" role="status">
          <span>{change.summary}</span>
          <button type="button" className="text-button" onClick={change.show}>{t("Show")}</button>
          <IconButton icon="close" label="Dismiss change notice" className="is-small" onClick={change.dismiss} />
        </p>
      )}
      <p className={`sync-place${bad ? " is-bad" : ""}${status.state === "saved" && !bad ? " is-live" : ""}`}><strong>{place}</strong><span className={status.state === "saved" && !bad ? "sr-only" : undefined}>{state}</span></p>
    </footer>
  );
}
