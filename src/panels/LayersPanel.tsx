import { type DragEvent, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { IconButton, NameField } from "../components/controls.tsx";
import { Icon, type IconName } from "../components/icons.tsx";
import { ancestorsOf, isInside, isLocked } from "../core/tree.ts";
import type { CanvasDoc, LayerNode, LayerPatchOp } from "../core/types.ts";
import { canHold } from "../interaction/drop.ts";
import { deleteSelection } from "../interaction/keyboard.ts";
import { useApp, useEditor } from "../state/useEditor.ts";

interface Row {
  readonly node: LayerNode;
  readonly depth: number;
  readonly open: boolean;
  readonly expandable: boolean;
}

function iconFor(doc: CanvasDoc, node: LayerNode): IconName {
  if (doc.frames[node.id]) return "frame";
  if (node.tag === "img" || node.tag === "svg") return "image";
  if (node.tag === "a") return "link";
  if (node.text !== undefined && node.children.length === 0 && node.tag !== "button") return "text";
  return node.styles.display?.includes("flex") ? "row" : "box";
}

function buildRows(doc: CanvasDoc, frameIds: readonly string[], open: ReadonlySet<string>, query: string): Row[] {
  const needle = query.trim().toLowerCase();
  const rows: Row[] = [];
  const matches = (id: string): boolean => {
    const node = doc.nodes[id]!;
    return `${node.name}\n${node.text ?? ""}\n${node.tag}`.toLowerCase().includes(needle) || (node.tag !== "svg" && node.children.some(matches));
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

type DropPlace = { readonly id: string; readonly where: "before" | "after" | "inside" };

function dropOp(doc: CanvasDoc, moving: string, { id, where }: DropPlace): LayerPatchOp | null {
  if (moving === id || isInside(doc, id, moving)) return null;
  const frame = doc.frames[moving];
  const target = doc.nodes[id]!;
  const parentId = frame ? frame.pageId : where === "inside" ? id : target.parentId;
  if (!parentId || (frame && (!doc.frames[id] || where === "inside")) || (!frame && !canHold(doc, parentId))) return null;
  const list = (frame ? doc.pages.find((page) => page.id === parentId)!.frameIds : doc.nodes[parentId]!.children).filter((item) => item !== moving);
  return { op: "move", nodeId: moving, parentId, index: where === "inside" ? list.length : list.indexOf(id) + (where === "after" ? 1 : 0) };
}

function Pages() {
  const { editor } = useApp();
  const pages = useEditor((state) => state.doc.pages);
  const pageId = useEditor((state) => state.pageId);
  const [renaming, setRenaming] = useState<string | null>(null);
  return (
    <section className="pages">
      <header><h2>Pages</h2><IconButton icon="plus" label="Add page" onClick={() => editor.addPage()} /></header>
      <ul>
        {pages.map((page) => (
          <li key={page.id} className={page.id === pageId ? "is-current" : ""}>
            {renaming === page.id
              ? <NameField value={page.name} label="Page name" onCommit={(name) => editor.renamePage(page.id, name)} onDone={() => setRenaming(null)} />
              : <button type="button" aria-current={page.id === pageId ? "page" : undefined} onClick={() => editor.openPage(page.id)} onDoubleClick={() => setRenaming(page.id)} onKeyDown={(event) => event.key === "F2" && setRenaming(page.id)}>{page.name}<span className="count">{page.frameIds.length}</span></button>}
            {pages.length > 1 && <IconButton icon="trash" label={`Delete ${page.name}`} onClick={() => editor.deletePage(page.id)} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function LayersPanel() {
  const { editor, view } = useApp();
  const doc = useEditor((state) => state.doc);
  const pageId = useEditor((state) => state.pageId);
  const selection = useEditor((state) => state.selection);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(doc.pages.flatMap((page) => page.frameIds.slice(0, 1))));
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropPlace | null>(null);
  const dragging = useRef<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const frameIds = doc.pages.find((page) => page.id === pageId)?.frameIds ?? [];
  const rows = useMemo(() => buildRows(doc, frameIds, open, query), [doc, frameIds, open, query]);
  const active = selection[0] && rows.some((row) => row.node.id === selection[0]) ? selection[0] : rows[0]?.node.id;

  // A layer picked on the canvas becomes visible in the list.
  useEffect(() => {
    const first = selection[0];
    if (!first) return;
    const parents = ancestorsOf(editor.state.doc, first).map((node) => node.id);
    setOpen((now) => (parents.every((id) => now.has(id)) ? now : new Set([...now, ...parents])));
    const timer = requestAnimationFrame(() => list.current?.querySelector(`[data-row="${CSS.escape(first)}"]`)?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(timer);
  }, [editor, selection]);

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
    const at = rows.indexOf(row);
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
  const onDragOver = (event: DragEvent, node: LayerNode) => {
    if (!dragging.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const at = (event.clientY - rect.top) / rect.height;
    const inside = canHold(doc, node.id) && !doc.frames[dragging.current];
    const place: DropPlace = { id: node.id, where: inside && at > 0.28 && at < 0.72 ? "inside" : at < 0.5 ? "before" : "after" };
    if (!dropOp(doc, dragging.current, place)) return setDrop(null);
    event.preventDefault();
    if (drop?.id !== place.id || drop.where !== place.where) setDrop(place);
  };
  const single = selection.length === 1 ? selection[0]! : null;

  return (
    <aside className="panel is-left" aria-label="Pages and layers">
      <Pages />
      <section className="layers">
        <header><h2>Layers</h2></header>
        <label className="search"><Icon name="search" /><span className="sr-only">Search layers</span><input type="search" value={query} placeholder="Search layers" onChange={(event) => setQuery(event.target.value)} /></label>
        {rows.length === 0 ? <p className="empty">{query ? `No layer matches "${query}".` : "This page has no artboards yet."}</p> : <ul ref={list} className="tree" role="tree" aria-label="Layers" aria-multiselectable="true">
          {rows.map((row) => {
            const { node, depth } = row;
            const selected = selection.includes(node.id);
            const inherited = !node.locked && isLocked(doc, node.id);
            return (
              <li key={node.id} role="none" className={`row${selected ? " is-selected" : ""}${node.hidden ? " is-hidden" : ""}${drop?.id === node.id ? ` drop-${drop.where}` : ""}`} style={{ "--depth": depth } as React.CSSProperties}
                draggable={renaming !== node.id}
                onDragStart={(event) => {
                  dragging.current = node.id;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", node.name);
                }}
                onDragOver={(event) => onDragOver(event, node)}
                onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget as Node | null) && setDrop(null)}
                onDragEnd={() => {
                  dragging.current = null;
                  setDrop(null);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const op = dragging.current && drop ? dropOp(doc, dragging.current, drop) : null;
                  if (op) editor.edit([op], "Reorder");
                  setDrop(null);
                }}
                onPointerEnter={() => view.overlay.setHover(node.id)} onPointerLeave={() => view.overlay.setHover(null)}>
                {row.expandable ? <button type="button" className={`twist${row.open ? " is-open" : ""}`} tabIndex={-1} aria-label={row.open ? `Close ${node.name}` : `Open ${node.name}`} onClick={() => toggle(node.id, !row.open)}><Icon name="chevron" /></button> : <span className="twist" />}
                {renaming === node.id ? (
                  <NameField value={node.name} label="Layer name" onCommit={(name) => editor.edit([{ op: "rename", nodeId: node.id, name }], "Rename")} onDone={() => {
                    setRenaming(null);
                    focusRow(node.id);
                  }} />
                ) : (
                  <button type="button" role="treeitem" data-row={node.id} className="row-name" aria-level={depth + 1} aria-selected={selected} aria-expanded={row.expandable ? row.open : undefined} tabIndex={active === node.id ? 0 : -1}
                    onClick={(event) => {
                      editor.select(event.shiftKey || event.metaKey || event.ctrlKey ? (selected ? selection.filter((id) => id !== node.id) : [...selection, node.id]) : [node.id]);
                      view.reveal(node.id);
                    }}
                    onDoubleClick={() => setRenaming(node.id)} onKeyDown={(event) => onKey(event, row)}>
                    <Icon name={iconFor(doc, node)} /><span>{node.name}</span>
                  </button>
                )}
                <IconButton icon={node.locked || inherited ? "lock" : "unlock"} label={node.locked ? `Unlock ${node.name}` : `Lock ${node.name}`} aria-pressed={Boolean(node.locked)} className={node.locked ? "is-on" : ""} tabIndex={-1} onClick={() => editor.edit([{ op: "toggle", nodeId: node.id, locked: !node.locked }], node.locked ? "Unlock" : "Lock")} />
                <IconButton icon={node.hidden ? "eyeOff" : "eye"} label={node.hidden ? `Show ${node.name}` : `Hide ${node.name}`} aria-pressed={Boolean(node.hidden)} className={node.hidden ? "is-on" : ""} tabIndex={-1} onClick={() => editor.edit([{ op: "toggle", nodeId: node.id, hidden: !node.hidden }], node.hidden ? "Show" : "Hide")} />
              </li>
            );
          })}
        </ul>}
        <footer className="row-actions" role="toolbar" aria-label="Selected layer">
          <IconButton icon="up" label="Move up" keys="Alt Up" disabled={!single} onClick={() => single && shift(single, -1)} />
          <IconButton icon="down" label="Move down" keys="Alt Down" disabled={!single} onClick={() => single && shift(single, 1)} />
          <IconButton icon={doc.nodes[single ?? ""]?.locked ? "lock" : "unlock"} label={doc.nodes[single ?? ""]?.locked ? "Unlock layer" : "Lock layer"} disabled={!single} onClick={() => single && editor.edit([{ op: "toggle", nodeId: single, locked: !doc.nodes[single]!.locked }], "Lock")} />
          <IconButton icon={doc.nodes[single ?? ""]?.hidden ? "eyeOff" : "eye"} label={doc.nodes[single ?? ""]?.hidden ? "Show layer" : "Hide layer"} disabled={!single} onClick={() => single && editor.edit([{ op: "toggle", nodeId: single, hidden: !doc.nodes[single]!.hidden }], "Hide")} />
          <button type="button" className="button" disabled={!single} onClick={() => single && setRenaming(single)}>Rename</button>
        </footer>
      </section>
    </aside>
  );
}
