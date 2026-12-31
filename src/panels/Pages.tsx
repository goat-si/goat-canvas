import { isImeKey } from "../interaction/ime.ts";
import { useState } from "react";
import { useT } from "../app/locale.ts";
import { IconButton, NameField } from "../components/controls.tsx";
import { useApp, useEditor } from "../state/useEditor.ts";

export function Pages() {
  const { editor } = useApp();
  const t = useT();
  const pages = useEditor((state) => state.doc.pages);
  const pageId = useEditor((state) => state.pageId);
  const [renaming, setRenaming] = useState<string | null>(null);
  return (
    <section className="pages">
      <header><h2>{t("Pages")}</h2><IconButton icon="plus" label={t("Add page")} className="is-small" onClick={() => editor.addPage()} /></header>
      <ul>
        {pages.map((page) => (
          <li key={page.id} className={page.id === pageId ? "is-current" : ""}>
            {renaming === page.id
              ? <NameField value={page.name} label="Page name" onCommit={(name) => editor.renamePage(page.id, name)} onDone={() => setRenaming(null)} />
              : <button type="button" aria-current={page.id === pageId ? "page" : undefined} onClick={() => editor.openPage(page.id)} onDoubleClick={() => setRenaming(page.id)} onKeyDown={(event) => !isImeKey(event.nativeEvent) && event.key === "F2" && setRenaming(page.id)}>{page.name}<span className="count">{page.frameIds.length}</span></button>}
            {renaming !== page.id && (
              <span className="page-actions">
                <IconButton icon="pencil" label={`Rename ${page.name}`} onClick={() => setRenaming(page.id)} />
                <IconButton icon="copy" label={`Duplicate ${page.name}`} onClick={() => editor.duplicatePage(page.id)} />
                {pages.length > 1 && <IconButton icon="trash" label={`Delete ${page.name}`} onClick={() => editor.deletePage(page.id)} />}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
