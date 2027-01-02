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
export type LayerNodeInput = LayerTreeInput | { readonly html: string } | UseInput;

/** Names a layer by what people see instead of by its ID. Every given field has to fit. */
export interface LayerQuery {
  /** Exactly this layer. For references in HTML. Operations have `nodeId` for it. */
  readonly id?: string;
  readonly name?: string;
  readonly text?: string;
  readonly tag?: string;
  /** Holds the same as this layer, such as the same drawing in another size or color. An ID. */
  readonly like?: string;
  /** Only in this artboard, layer or page: an ID, `@name` of the same batch, or the name of an artboard or page. */
  readonly in?: string;
  /** Which of several matches, counted from 1. Negative numbers count from the last one. */
  readonly nth?: number;
}

/** Stands for a layer that the document already has: an instance if it is a component, otherwise a copy. */
export interface UseInput {
  readonly use: string | LayerQuery;
  readonly name?: string;
  readonly styles?: StyleInput;
  /** Changes inside the copy. */
  readonly set?: readonly UseEdit[];
}
export interface UseEdit {
  readonly find: string | LayerQuery;
  readonly text?: string;
  readonly styles?: StyleInput;
  readonly hidden?: boolean;
}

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

/**
 * An operation as an agent may send it. `patch.ts` turns it into plain operations. `nodeId` and `parentId` also take `@name` for
 * what an earlier operation of the same batch has named with `as`.
 */
export interface LoosePatchOp {
  readonly op: LayerPatchOp["op"] | "update" | "replace" | "arrange" | "reset_overrides";
  readonly nodeId?: string;
  /** Instead of `nodeId`, for the same change on several layers. */
  readonly nodeIds?: readonly string[];
  /** Instead of `nodeId`. More than one match is an error unless `all` is set. */
  readonly find?: string | LayerQuery;
  readonly all?: boolean;
  readonly as?: string;
  /** duplicate: the caller wants to know the new ID of every layer. */
  readonly copiedIds?: boolean;
  readonly parentId?: string | null;
  readonly index?: number;
  readonly node?: LayerNodeInput;
  readonly styles?: StyleInput;
  readonly attrs?: AttrInput;
  readonly text?: string;
  /** Only this part of the old text turns into `text`. It has to occur once. */
  readonly old?: string;
  readonly name?: string;
  readonly hidden?: boolean;
  readonly locked?: boolean;
  /** reset_overrides: only these, such as `text`, `styles.color`, or `styles` for all of them. */
  readonly fields?: readonly string[];
  /** arrange: artboards in a row, and pixels between them. */
  readonly columns?: number;
  readonly gap?: number;
  readonly linkToArtboardId?: string | null;
  readonly transition?: Transition;
}

export interface PatchResult {
  readonly doc: CanvasDoc;
  /** What `find` led to, by the place of the operation in the batch. */
  readonly found?: readonly { readonly op: number; readonly ids: readonly string[]; /** Others of which only a part fits. */ readonly similar?: number }[];
  /** Things worth knowing that are no mistakes, one readable line each. */
  readonly notes?: readonly string[];
  /** Old and new IDs of each duplicate, by the place of the operation in the batch. */
  readonly copies?: readonly { readonly op: number; readonly ids: ReadonlyMap<string, string> }[];
  /** The IDs that the caller has chosen for new layers, and those that the layers have got. */
  readonly ids?: ReadonlyMap<string, string>;
  /** Everything the sanitizer removed, one readable line each. */
  readonly dropped: readonly string[];
  /** Top layers created by insert, duplicate and instantiate_component, in op order. */
  readonly created: readonly string[];
  /** Every layer that was added or changed. */
  readonly changed: readonly string[];
  /** Artboards whose `rev` rose. */
  readonly frames: readonly string[];
  /** Layers that an operation has moved or unlocked, also if nothing else about them is different. */
  readonly moved?: readonly string[];
  readonly unlocked?: readonly string[];
}
