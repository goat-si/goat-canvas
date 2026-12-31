export type StyleMap = Readonly<Record<string, string>>;
export type AttrMap = Readonly<Record<string, string>>;
export type Transition = "instant" | "fade" | "slide";

export interface LayerNode {
  readonly id: string;
  readonly tag: string;
  readonly name: string;
  /** null only for the root layer of an artboard, which shares the artboard's ID. */
  readonly parentId: string | null;
  readonly children: readonly string[];
  readonly styles: StyleMap;
  readonly attrs: AttrMap;
  readonly text?: string;
  readonly hidden?: boolean;
  readonly locked?: boolean;
  /** A reusable master, the master of an instance root, or the source of a copied descendant. */
  readonly component?: true;
  readonly instanceOf?: string;
  readonly sourceId?: string;
  /** Local fields, using the same keys as edits (e.g. text, hidden, styles.background-color). */
  readonly overrides?: readonly string[];
  readonly linkToArtboardId?: string;
  readonly transition?: Transition;
  /** How often the layer changed its parent. If two stored artboards both hold it, the higher number is the newer place. */
  readonly moves?: number;
  /** The version of each field that was edited (versions.ts). */
  readonly edits?: Readonly<Record<string, string>>;
}

export interface ArtboardFrame {
  readonly id: string;
  readonly pageId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Rises with every content change. Agents send it back as `expectedRev`. */
  readonly rev: number;
  readonly restoredFrom?: string;
}

export interface CanvasPage {
  readonly id: string;
  readonly name: string;
  readonly frameIds: readonly string[];
}

export interface CommentMessage {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly at: number;
}

export interface CanvasComment {
  readonly id: string;
  readonly pageId: string;
  readonly frameId?: string;
  readonly nodeId?: string;
  /** Position inside the anchor layer, 0 to 1 on each axis. */
  readonly u: number;
  readonly v: number;
  /** Fallback position in artboard coordinates, or canvas coordinates without an artboard. */
  readonly x: number;
  readonly y: number;
  readonly resolved: boolean;
  readonly messages: readonly CommentMessage[];
}

export interface CanvasDoc {
  /** Who edits this document here (versions.ts). Lives in memory only. */
  readonly author?: string;
  readonly id: string;
  readonly name: string;
  readonly pages: readonly CanvasPage[];
  readonly frames: Readonly<Record<string, ArtboardFrame>>;
  readonly nodes: Readonly<Record<string, LayerNode>>;
  readonly comments: Readonly<Record<string, CanvasComment>>;
  /** Design tokens by name. A style refers to one as `$name`. */
  readonly tokens?: Readonly<Record<string, string>>;
}

export type StyleInput = Readonly<Record<string, string | number | null>>;
export type AttrInput = Readonly<Record<string, string | number | boolean | null>>;

export interface LayerTreeInput {
  readonly id?: string;
  readonly tag?: string;
  readonly name?: string;
  readonly text?: string;
  readonly styles?: StyleInput;
  readonly attrs?: AttrInput;
  readonly children?: readonly LayerNodeInput[];
  readonly hidden?: boolean;
  readonly locked?: boolean;
}

/** A layer as a tree, or as an HTML fragment with inline styles. */
export type LayerNodeInput = LayerTreeInput | { readonly html: string };

export type LayerPatchOp =
  | { readonly op: "create_component"; readonly nodeId: string }
  | { readonly op: "instantiate_component"; readonly nodeId: string; readonly parentId: string; readonly index?: number }
  | { readonly op: "detach_instance"; readonly nodeId: string }
  | { readonly op: "set_link"; readonly nodeId: string; readonly linkToArtboardId: string | null; readonly transition?: Transition }
  | { readonly op: "insert"; readonly parentId: string; readonly index?: number; readonly node: LayerNodeInput }
  | { readonly op: "update_style"; readonly nodeId: string; readonly styles: StyleInput }
  | { readonly op: "update_text"; readonly nodeId: string; readonly text: string }
  | { readonly op: "update_attrs"; readonly nodeId: string; readonly attrs: AttrInput }
  | { readonly op: "rename"; readonly nodeId: string; readonly name: string }
  | { readonly op: "toggle"; readonly nodeId: string; readonly hidden?: boolean; readonly locked?: boolean }
  | { readonly op: "move"; readonly nodeId: string; readonly parentId: string; readonly index?: number }
  | { readonly op: "duplicate"; readonly nodeId: string; readonly parentId?: string | null }
  | { readonly op: "delete"; readonly nodeId: string };

export interface PatchResult {
  readonly doc: CanvasDoc;
  /** Everything the sanitizer removed, one readable line each. */
  readonly dropped: readonly string[];
  /** Top layers created by insert, duplicate and instantiate_component, in op order. */
  readonly created: readonly string[];
  /** Every layer that was added or changed. */
  readonly changed: readonly string[];
  /** Artboards whose `rev` rose. */
  readonly frames: readonly string[];
}
