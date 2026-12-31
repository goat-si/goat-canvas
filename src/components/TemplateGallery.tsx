import { useLayoutEffect, useRef, useState } from "react";
import { readGalleryLocale, readGalleryOverride, setGalleryLocale, useLocale, useT } from "../app/locale.ts";
import { createDoc } from "../core/pages.ts";
import { applyLayerPatches } from "../core/patch.ts";
import { type TemplateDefinition, type TemplateLocale, templateRoot, TEMPLATES } from "../core/templates.ts";
import { FrameRenderer } from "../renderer/frameRenderer.ts";
import { useApp } from "../state/useEditor.ts";
import { IconButton } from "./controls.tsx";
import { Modal } from "./Modal.tsx";
import "../styles/templates.css";

// Use the same sanitized tree and shadow renderer as the canvas. A thumbnail never enters editor history.
function Thumbnail({ template, locale }: { template: TemplateDefinition; locale: TemplateLocale }) {
  const preview = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const mount = preview.current!;
    const empty = createDoc();
    const { doc, created } = applyLayerPatches(empty, [
      { op: "insert", parentId: empty.pages[0]!.id, node: templateRoot(template.id, locale) },
    ]);
    const renderer = new FrameRenderer(created[0]!);
    renderer.render(doc);
    mount.append(renderer.host);
    return () => renderer.host.remove();
  }, [template, locale]);
  return (
    <span className="template-preview" inert aria-hidden="true">
      <svg viewBox={`0 0 ${template.width} ${template.height}`} width="100%" height="100%">
        <foreignObject width={template.width} height={template.height}>
          <div ref={preview} />
        </foreignObject>
      </svg>
    </span>
  );
}

export function TemplateGallery() {
  const { editor, view } = useApp();
  const studioLocale = useLocale();
  const t = useT();
  const [override, setOverride] = useState<TemplateLocale | null>(() => readGalleryOverride());
  const locale = override ?? readGalleryLocale(studioLocale);
  const close = () => editor.set({ modal: null });
  const insert = (template: TemplateDefinition) => {
    view.text.finish();
    const node = templateRoot(template.id, locale);
    const result = editor.edit([{ op: "insert", parentId: editor.state.pageId, node }], `Insert ${template.name[locale]}`, ({ created }) => created);
    if (!result) return;
    close();
    requestAnimationFrame(() => {
      view.fitSelection(result.created);
      view.viewport.focus({ preventScroll: true });
    });
  };
  const title = locale === "ko" ? "시작 템플릿" : t("Starter templates");
  return (
    <Modal label={title} className="templates" onClose={close}>
      <header>
        <h2 lang={locale}>{title}</h2>
        <div role="group" className="template-languages" aria-label={t("Template language")}>
          {(["en", "ko"] as const).map((key) => (
            <button key={key} type="button" lang={key} aria-pressed={key === locale} onClick={() => {
              setOverride(key);
              setGalleryLocale(key);
            }}>{key === "en" ? t("English") : "한국어"}</button>
          ))}
        </div>
        <IconButton icon="close" label={t("Close")} onClick={close} />
      </header>
      <div className="template-grid" lang={locale}>
        {TEMPLATES.map((template) => (
          <button key={template.id} type="button" data-template={template.id} onClick={() => insert(template)}>
            <Thumbnail template={template} locale={locale} />
            <span>{template.name[locale]}</span>
            <small>{template.width} × {template.height}</small>
          </button>
        ))}
      </div>
    </Modal>
  );
}
