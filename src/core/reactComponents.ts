import { subtreeIds } from "./tree.ts";
import type { CanvasDoc, LayerNode } from "./types.ts";

type Value = string | boolean | Record<string, string | boolean | number>;
type Copy = { root: LayerNode; layers: Map<string, LayerNode>; args: string[] };

function unique(base: string, names: Set<string>) {
  let name = base;
  for (let i = 2; names.has(name); i++) name = base + i;
  names.add(name);
  return name;
}

/** A template is shared by all occurrences. Only values that differ become props. */
export class ReactComponent {
  readonly name: string;
  readonly master: LayerNode;
  private readonly names = new Set<string>();
  private readonly copies: Copy[] = [];
  private readonly defaults: string[] = [];
  private readonly identifier: (name: string) => string;

  constructor(name: string, master: LayerNode, identifier: (name: string) => string) {
    this.name = name;
    this.master = master;
    this.identifier = identifier;
  }

  register(doc: CanvasDoc, root: LayerNode): boolean {
    const layers = new Map([[this.master.id, root]]);
    for (const id of subtreeIds(doc.nodes, root.id).slice(1)) {
      const node = doc.nodes[id]!;
      layers.set(node.sourceId ?? id, node);
    }
    // A partially received copy may still show an older structure. Export exactly
    // what is visible until every source layer has its counterpart.
    for (const [id, node] of layers) {
      const source = doc.nodes[id];
      if (!source || source.tag !== node.tag || node.children.length !== source.children.length ||
        source.children.some((child, i) => layers.get(child)?.id !== node.children[i])) return false;
    }
    this.copies.push({ root, layers, args: [] });
    return true;
  }

  prop(node: LayerNode, kind: string, read: (layer: LayerNode) => Value): string | undefined {
    const initial = JSON.stringify(read(node));
    const values = this.copies.map(({ layers }) => JSON.stringify(read(layers.get(node.id)!)));
    if (values.every((value) => value === initial)) return;
    const base = this.identifier(node.name) + kind;
    const key = unique(base[0]!.toLowerCase() + base.slice(1), this.names);
    this.defaults.push(`${key} = ${initial}`);
    this.copies.forEach(({ args }, i) => {
      if (values[i] !== initial) args.push(`${key}={${values[i]}}`);
    });
    return key;
  }

  define(body: string): string {
    const params = this.defaults.length ? `{ ${this.defaults.join(", ")} }` : "";
    return `function ${this.name}(${params}) {\n  return (\n${body}\n  );\n}`;
  }

  calls(): [string, string][] {
    return this.copies.map(({ root, args }) => [root.id, `<${[this.name, ...args].join(" ")} />`]);
  }
}

/** Include masters from other artboards even when only their instances are exported. */
export function reactComponents(doc: CanvasDoc, top: LayerNode, identifier: (name: string) => string): ReactComponent[] {
  const names = new Set([identifier(top.name)]);
  const groups = new Map<string, ReactComponent>();
  function visit(node: LayerNode) {
    const master = node.instanceOf ? doc.nodes[node.instanceOf] : node !== top ? node : undefined;
    if (master?.component) {
      const component = groups.get(master.id) ?? new ReactComponent(unique(identifier(master.name), names), master, identifier);
      if (component.register(doc, node)) {
        groups.set(master.id, component);
        return;
      }
    }
    for (const child of node.children) if (!doc.nodes[child]!.hidden) visit(doc.nodes[child]!);
  }
  visit(top);
  return [...groups.values()];
}
