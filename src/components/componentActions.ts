import { containsComponent, insideMaster, instanceRoot } from "../core/components.ts";
import { isContainerTag } from "../core/sanitizer.ts";
import { frameOf, isLocked } from "../core/tree.ts";
import type { CanvasDoc, LayerNode } from "../core/types.ts";
import type { CanvasView } from "../interaction/canvasView.ts";
import { canHold } from "../interaction/drop.ts";
import type { Command } from "./commands.ts";
import { altMod } from "./keys.ts";

export function canCreateComponent(doc: CanvasDoc, id: string): boolean {
  const node = doc.nodes[id];
  return !!node && isContainerTag(node.tag) && !isLocked(doc, id) && !insideMaster(doc, id) &&
    !instanceRoot(doc, id) && !containsComponent(doc, id);
}

export function createComponent(view: CanvasView, nodeId: string) {
  const { editor } = view;
  if (!canCreateComponent(editor.state.doc, nodeId)) return;
  if (editor.edit([{ op: "create_component", nodeId }], "Create component")) editor.openRight("design");
}

export function showComponent(view: CanvasView, id: string) {
  const { editor } = view;
  const frame = frameOf(editor.state.doc, id);
  if (!frame) return;
  editor.openPage(frame.pageId);
  editor.select([id]);
  editor.openRight("design");
  view.reveal(id);
}

export function createInstance(view: CanvasView, nodeId: string, parentId: string) {
  const { doc } = view.editor.state;
  // The palette keeps its initial list while remote edits can change a destination.
  if (doc.nodes[parentId] && isLocked(doc, parentId)) {
    view.editor.toast("Unlock the destination before placing an instance");
    return;
  }
  const result = view.editor.edit([{ op: "instantiate_component", nodeId, parentId }], "Create instance");
  const copy = result?.created[0];
  if (copy) showComponent(view, copy);
}

export function detachInstance(view: CanvasView, nodeId: string) {
  if (isLocked(view.editor.state.doc, nodeId)) {
    view.editor.toast("Unlock this instance before detaching it");
    return;
  }
  view.editor.edit([{ op: "detach_instance", nodeId }], "Detach instance");
}

/** Offer other artboards first, then the component's own board for an in-place copy. */
export function instanceDestinations(doc: CanvasDoc, master: LayerNode) {
  const own = frameOf(doc, master.id)!;
  const frames = doc.pages.flatMap((page) => page.frameIds.filter((id) =>
    canHold(doc, id) && !doc.nodes[id]!.component && !doc.nodes[id]!.instanceOf,
  ).map((id) => ({ value: id, label: (doc.pages.length > 1 ? page.name + " / " : "") + doc.nodes[id]!.name })));
  if (doc.frames[master.id]) frames.unshift({ value: own.pageId, label: "New artboard" });
  else frames.sort((a, b) => Number(a.value === own.id) - Number(b.value === own.id));
  return frames;
}

/** The context menu and the command palette share the same enabled actions. */
export function componentActions(view: CanvasView, id: string): Command[] {
  const { doc } = view.editor.state;
  const node = doc.nodes[id];
  if (!node) return [];
  const root = instanceRoot(doc, id);
  if (root) {
    const commands: Command[] = [];
    const master = doc.nodes[root.instanceOf!];
    if (master?.component) commands.push({ id: "go-to-master", group: "Actions", label: "Go to master component", icon: "component", run: () => showComponent(view, master.id) });
    if (!isLocked(doc, root.id)) commands.push({ id: "detach", group: "Actions", label: "Detach instance", icon: "instance", run: () => detachInstance(view, root.id) });
    return commands;
  }
  if (node.component) {
    const dest = instanceDestinations(doc, node)[0];
    return dest ? [{ id: "create-instance", group: "Actions", label: "Create instance", icon: "instance", hint: dest.label, run: () => createInstance(view, id, dest.value) }] : [];
  }
  return canCreateComponent(doc, id) ? [{
    id: "create-component", group: "Actions", label: "Create component", words: "master reusable component", keys: altMod("K"), icon: "component",
    run: () => createComponent(view, id),
  }] : [];
}

/** Inserting from the palette uses the selected destination, even on a different page. */
export function insertInstanceCommands(view: CanvasView, parentId: string): Command[] {
  const { doc } = view.editor.state;
  if (!canHold(doc, parentId) || isLocked(doc, parentId) || insideMaster(doc, parentId) || instanceRoot(doc, parentId)) return [];
  return Object.values(doc.nodes).filter((node) => node.component).map((master) => ({
    id: `instance-${master.id}`, group: "Blocks", icon: "instance", label: `Insert instance of ${master.name}`,
    hint: doc.nodes[parentId]!.name, words: "component reuse", run: () => createInstance(view, master.id, parentId),
  }));
}
