import { isImeKey } from "../interaction/ime.ts";
import { type DragEvent, type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/locale.ts";
import { IconButton, NameField } from "../components/controls.tsx";
import { Icon, type IconName } from "../components/icons.tsx";
import { SheetGrip } from "../components/SheetGrip.tsx";
import { useToolRail } from "../components/railLayout.ts";
import { DocName, SaveStatus } from "../components/TopBar.tsx";
import { ancestorsOf, isLocked, topMost } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import { deleteSelection } from "../interaction/keyboard.ts";
import { useApp, useEditor } from "../state/useEditor.ts";
import { type DropPlace, dropOps, placeAt } from "./layerDrop.ts";
import { Pages } from "./Pages.tsx";
import { useLayerWindow } from "./useLayerWindow.ts";
import { SyncStatus } from "./SyncStatus.tsx";

interface Row {
  readonly node: LayerNode;
  readonly depth: number;
  readonly open: boolean;
  readonly expandable: boolean;
}

function iconFor(doc: CanvasDoc, node: LayerNode): IconName {
  if (node.component) return "component";
  if (node.instanceOf) return "instance";
  if (doc.frames[node.id]) return "frame";
  if (node.tag === "img" || node.tag === "svg") return "image";
  if (node.tag === "a") return "link";
  if (node.text !== undefined && node.children.length === 0 && node.tag !== "button") return "text";
  return node.styles.display?.includes("flex") ? "row" : "box";
}

const fits = (node: LayerNode, needle: string) => `${node.name}\n${node.text ?? ""}\n${node.tag}`.toLowerCase().includes(needle);

function buildRows(doc: CanvasDoc, frameIds: readonly string[], open: ReadonlySet<string>, query: string): Row[] {
  const needle = query.trim().toLowerCase();
  const rows: Row[] = [];
  const matches = (id: string): boolean => {
    const node = doc.nodes[id]!;
    return fits(node, needle) || (node.tag !== "svg" && node.children.some(matches));
  };
  const visit = (id: string, depth: number) => {
    const node = doc.nodes[id];
    if (!node || (needle && !matches(id))) return;
    // A drawing is one layer to a person. Its paths would only be noise here.
    const expandable = node.children.length > 0 && node.tag !== "svg";
    const isOpen = expandable && (needle !== "" || open.has(id));
    rows.push({ node, depth, open: isOpen, expandable });
    if (isOpen) for (const child of node.children) visit(child, depth + 1);
  };
  for (const id of frameIds) visit(id, 0);
  return rows;
}

/** What can be done with the selected row without a drag or a hover, which a touch screen does not have. */
function RowActions({ id: single, onShift, onRename }: { id: string | null; onShift: (id: string, by: 1 | -1) => void; onRename: (id: string) => void }) {
  const t = useT();
  const { editor } = useApp();
  const doc = useEditor((state) => state.doc);
  const lockHolder = single && !doc.nodes[single]?.locked ? ancestorsOf(doc, single).find((node) => node.locked) : undefined;
  return (
    <footer className="row-actions" role="toolbar" aria-label={t("Selected layer")}>
      <IconButton icon="up" label="Move up" keys="Alt Up" disabled={!single} onClick={() => single && onShift(single, -1)} />
      <IconButton icon="down" label="Move down" keys="Alt Down" disabled={!single} onClick={() => single && onShift(single, 1)} />
      <IconButton icon={single && isLocked(doc, single) ? "lock" : "unlock"} label={doc.nodes[single ?? ""]?.locked ? "Unlock layer" : "Lock layer"} {...(lockHolder ? { title: t('Locked by "{name}"', { name: lockHolder.name }) } : {})} disabled={!single} onClick={() => single && editor.edit([{ op: "toggle", nodeId: single, locked: !doc.nodes[single]!.locked }], "Lock")} />
      <IconButton icon={doc.nodes[single ?? ""]?.hidden ? "eyeOff" : "eye"} label={doc.nodes[single ?? ""]?.hidden ? "Show layer" : "Hide layer"} disabled={!single} onClick={() => single && editor.edit([{ op: "toggle", nodeId: single, hidden: !doc.nodes[single]!.hidden }], "Hide")} />
      <button type="button" className="button" disabled={!single} onClick={() => single && onRename(single)}>{t("Rename")}</button>
    </footer>
  );
}

function RowToggles({ node }: { node: LayerNode }) {
  const t = useT();
  const { editor } = useApp();
  const holder = useEditor((state) => (node.locked ? undefined : ancestorsOf(state.doc, node.id).find((parent) => parent.locked)));
  return (
    <>
      <IconButton icon={node.locked || holder ? "lock" : "unlock"} label={t(node.locked ? "Unlock {name}" : "Lock {name}", { name: node.name })} {...(holder ? { title: t('Locked by "{name}"', { name: holder.name }) } : {})} aria-pressed={Boolean(node.locked)} className={node.locked || holder ? "is-on" : ""} tabIndex={-1} onClick={() => editor.edit([{ op: "toggle", nodeId: node.id, locked: !node.locked }], node.locked ? "Unlock" : "Lock")} />
      <IconButton icon={node.hidden ? "eyeOff" : "eye"} label={t(node.hidden ? "Show {name}" : "Hide {name}", { name: node.name })} aria-pressed={Boolean(node.hidden)} className={node.hidden ? "is-on" : ""} tabIndex={-1} onClick={() => editor.edit([{ op: "toggle", nodeId: node.id, hidden: !node.hidden }], node.hidden ? "Show" : "Hide")} />
    </>
  );
}

function rowSelection(selection: readonly string[], id: string, selected: boolean, event: React.MouseEvent): readonly string[] {
  if (!event.shiftKey && !event.metaKey && !event.ctrlKey) return [id];
  return selected ? selection.filter((item) => item !== id) : [...selection, id];
}

export function LayersPanel() {
  const { editor, view } = useApp();
  const t = useT();
  const rail = useToolRail();
  const doc = useEditor((state) => state.doc);
  const pageId = useEditor((state) => state.pageId);
  const selection = useEditor((state) => state.selection);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(doc.pages.flatMap((page) => page.frameIds.slice(0, 1))));
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropPlace | null>(null);
  const dragging = useRef<readonly string[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const frameIds = doc.pages.find((page) => page.id === pageId)?.frameIds ?? [];
  const rows = useMemo(() => buildRows(doc, frameIds, open, query), [doc, frameIds, open, query]);
  const found = query.trim() === "" ? null : rows.filter((row) => fits(row.node, query.trim().toLowerCase())).length;
  const indices = useMemo(() => new Map(rows.map((row, index) => [row.node.id, index])), [rows]);
  const selectedIds = useMemo(() => new Set(selection), [selection]);
  const { active, visible, remaining, step } = useLayerWindow(list, indices, selection[0], renaming, source);

  // A layer picked on the canvas becomes visible in the list.
  useLayoutEffect(() => {
    const first = selection[0];
    if (!first) return;
    const parents = ancestorsOf(editor.state.doc, first).map((node) => node.id);
    setOpen((now) => (parents.every((id) => now.has(id)) ? now : new Set([...now, ...parents])));
  }, [editor, selection]);

  // Run again after expanding a previously collapsed parent and measuring the first row.
  useLayoutEffect(() => {
    const first = selection[0];
    if (first) list.current?.querySelector(`[data-row="${CSS.escape(first)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selection, active, step]);

  const toggle = (id: string, value: boolean) => setOpen((now) => {
    const next = new Set(now);
    if (value) next.add(id);
    else next.delete(id);
    return next;
  });
  const focusRow = (id: string | undefined) => {
    if (!id) return;
    editor.select([id]);
    requestAnimationFrame(() => (list.current?.querySelector(`[data-row="${CSS.escape(id)}"]`) as HTMLElement | null)?.focus());
  };
  const shift = (id: string, by: 1 | -1) => {
    const node = doc.nodes[id]!;
    const frame = doc.frames[id];
    const parentId = node.parentId ?? frame!.pageId;
    const siblings = frame ? frameIds : doc.nodes[parentId]!.children;
    const index = siblings.indexOf(id) + by;
    if (index >= 0 && index < siblings.length) editor.edit([{ op: "move", nodeId: id, parentId, index }], "Reorder");
  };

  const onKey = (event: KeyboardEvent, row: Row) => {
    if (isImeKey(event.nativeEvent)) return;
    const at = indices.get(row.node.id)!;
    const { id } = row.node;
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) shift(id, event.key === "ArrowUp" ? -1 : 1);
    else if (event.metaKey || event.ctrlKey || event.altKey) return;
    else if (event.key === "ArrowDown") focusRow(rows[at + 1]?.node.id);
    else if (event.key === "ArrowUp") focusRow(rows[at - 1]?.node.id);
    else if (event.key === "ArrowRight") row.expandable && !row.open ? toggle(id, true) : focusRow(row.open ? rows[at + 1]?.node.id : undefined);
    else if (event.key === "ArrowLeft") row.open ? toggle(id, false) : focusRow(row.node.parentId ?? undefined);
    else if (event.key === "Enter" || event.key === "F2") setRenaming(id);
    else if (event.key === "Backspace" || event.key === "Delete") deleteSelection(view);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onDragOver = (event: DragEvent, { node, open: isOpen }: Row) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const place = placeAt(doc, dragging.current, node.id, (event.clientY - rect.top) / rect.height, isOpen);
    if (place) event.preventDefault();
    setDrop((now) => (now?.id === place?.id && now?.where === place?.where ? now : place));
  };
  const single = selection.length === 1 ? selection[0]! : null;

  return (
    <aside className="panel is-left" aria-label={t("Pages and layers")}>
      <SheetGrip side="left" />
      {rail && <header className="panel-title"><DocName /><SaveStatus /></header>}
      <Pages />
      <section className="layers">
        <header><h2>{t("Layers")}</h2>{found !== null && <span className="count" role="status">{found} {t("found")}</span>}</header>
        <label className="search"><Icon name="search" /><span className="sr-only">{t("Search layers")}</span><input type="search" value={query} placeholder={t("Search layers")} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
          if (isImeKey(event.nativeEvent) || event.key !== "Escape" || !query) return;
          event.preventDefault();
          setQuery("");
        }} /></label>
        {rows.length === 0 ? <p className="empty">{query ? t("No layer matches \"{query}\".", { query }) : t("This page has no artboards yet.")}</p> : <ul ref={list} className="tree" role="tree" aria-label={t("Layers")} aria-multiselectable="true">
          {visible.map(({ index, gap }) => {
            const row = rows[index]!;
            const { node, depth } = row;
            const selected = selectedIds.has(node.id);
            return (
              <li key={node.id} role="none" className={`row${selected ? " is-selected" : ""}${node.hidden ? " is-hidden" : ""}${drop?.id === node.id ? ` drop-${drop.where}` : ""}`} style={{ "--depth": depth, marginTop: gap || undefined } as React.CSSProperties}
                draggable={renaming !== node.id}
                onDragStart={(event) => {
                  setSource(node.id);
                  const inList = (id: string) => indices.get(id) ?? -1;
                  // A row of the selection takes the whole selection along.
                  dragging.current = selected ? topMost(doc, selection).sort((a, b) => inList(a) - inList(b)) : [node.id];
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", node.name);
                }}
                onDragOver={(event) => onDragOver(event, row)}
                onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget as Node | null) && setDrop(null)}
                onDragEnd={() => {
                  setSource(null);
                  dragging.current = [];
                  setDrop(null);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (drop) {
                    editor.edit(dropOps(doc, dragging.current, drop), "Reorder");
                    if (drop.where === "inside") toggle(drop.id, true);
                  }
                  setDrop(null);
                }}
                onPointerEnter={() => view.overlay.setHover(node.id)} onPointerLeave={() => view.overlay.setHover(null)}>
                {depth > 0 && <span className="guides" aria-hidden="true" />}
                {row.expandable ? <button type="button" className={`twist${row.open ? " is-open" : ""}`} tabIndex={-1} aria-label={t(row.open ? "Close {name}" : "Open {name}", { name: node.name })} onClick={() => toggle(node.id, !row.open)}><Icon name="chevron" /></button> : <span className="twist" />}
                {renaming === node.id ? (
                  <NameField value={node.name} label="Layer name" onCommit={(name) => editor.edit([{ op: "rename", nodeId: node.id, name }], "Rename")} onDone={() => {
                    setRenaming(null);
                    focusRow(node.id);
                  }} />
                ) : (
                  <button type="button" role="treeitem" data-row={node.id} aria-description={node.component ? t("Master component") : node.instanceOf ? t("Instance") : undefined} className="row-name" aria-level={depth + 1} aria-selected={selected} aria-expanded={row.expandable ? row.open : undefined} tabIndex={active === index ? 0 : -1}
                    onClick={(event) => {
                      editor.select(rowSelection(selection, node.id, selected, event));
                      view.reveal(node.id);
                    }}
                    onDoubleClick={() => setRenaming(node.id)} onKeyDown={(event) => onKey(event, row)}>
                    <Icon name={iconFor(doc, node)} /><span>{node.name}</span>
                  </button>
                )}
                <RowToggles node={node} />
              </li>
            );
          })}
          {remaining > 0 && <li aria-hidden="true" role="none" style={{ height: remaining }} />}
        </ul>}
        <RowActions id={single} onShift={shift} onRename={setRenaming} />
      </section>
      <SyncStatus />
    </aside>
  );
}
