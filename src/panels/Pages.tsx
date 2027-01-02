import { isImeKey } from "../interaction/ime.ts";
import { useState } from "react";
import { useT } from "../app/locale.ts";
import { IconButton, NameField } from "../components/controls.tsx";
import { useMedia } from "../components/useMedia.ts";
import type { CanvasPage } from "../core/types.ts";
import { SHEET } from "../state/editor.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

function PageActions({ page, onRename }: { page: CanvasPage; onRename: () => void }) {
  const { editor } = useApp();
  const t = useT();
  const only = useEditor((state) => state.doc.pages.length === 1);
  const { name } = page;
  return (
    <span className="page-actions">
      <IconButton icon="pencil" label={t("Rename {name}", { name })} onClick={onRename} />
      <IconButton icon="copy" label={t("Duplicate {name}", { name })} onClick={() => editor.duplicatePage(page.id)} />
      {!only && <IconButton icon="trash" label={t("Delete {name}", { name })} onClick={() => editor.deletePage(page.id)} />}
    </span>
  );
}

/** A list in a side panel. In a bottom sheet, where height is scarce, one row with the open page and what can be done with it. */
export function Pages() {
  const { editor } = useApp();
  const t = useT();
  const pages = useEditor((state) => state.doc.pages);
  const pageId = useEditor((state) => state.pageId);
  const sheet = useMedia(`(max-width: ${SHEET}px)`);
  const [renaming, setRenaming] = useState<string | null>(null);
  const nameField = (page: CanvasPage) => <NameField value={page.name} label="Page name" onCommit={(name) => editor.renamePage(page.id, name)} onDone={() => setRenaming(null)} />;
  const add = <IconButton icon="plus" label="Add page" className="is-small" onClick={() => editor.addPage()} />;
  const current = pages.find((page) => page.id === pageId);
  if (sheet && current) return (
    <section className="pages is-row" aria-label={t("Pages")}>
      {renaming === current.id ? nameField(current) : (
        <>
          <select aria-label={t("Page")} value={current.id} onChange={(event) => editor.openPage(event.target.value)}>
            {pages.map((page) => <option key={page.id} value={page.id}>{page.name}</option>)}
          </select>
          <PageActions page={current} onRename={() => setRenaming(current.id)} />
        </>
      )}
      {add}
    </section>
  );
  return (
    <section className="pages">
      <header><h2>{t("Pages")}</h2>{add}</header>
      <ul>
        {pages.map((page) => (
          <li key={page.id} className={page.id === pageId ? "is-current" : ""}>
            {renaming === page.id
              ? nameField(page)
              : <button type="button" aria-current={page.id === pageId ? "page" : undefined} onClick={() => editor.openPage(page.id)} onDoubleClick={() => setRenaming(page.id)} onKeyDown={(event) => !isImeKey(event.nativeEvent) && event.key === "F2" && setRenaming(page.id)}>{page.name}<span className="count">{page.frameIds.length}</span></button>}
            {renaming !== page.id && <PageActions page={page} onRename={() => setRenaming(page.id)} />}
          </li>
        ))}
      </ul>
    </section>
  );
}
