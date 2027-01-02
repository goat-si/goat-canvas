# M0 Frozen Contracts — GOAT Apps Platform × GOAT Canvas

## Contract 1: `goat-app.json` (v1)
- `schemaVersion`: `1`
- `id`: kebab-case identifier (e.g. `goat-canvas`)
- `slug`: snake_case MCP namespace segment (`[a-z0-9_]+`, e.g. `goat_canvas`)
- `level`: `1` (sandboxed web/wasm bundle <= 32 MiB, SHA-256 deduped) | `2` (local `lazy_stdio` MCP sidecar + idle reaper)
- `runtime`: Level 1 `{ entry, bundleMaxBytes, wasm }` | Level 2 `{ entry?, sidecar: { command, args, idleTimeoutSecs } }`
- `ui`: `{ slots: ("rail"|"right_dock"|"tab"|"modal")[], defaultSlot, icon }`
- `permissions`: `{ storage: bool, composerChip: bool, network: bool (default false), localAgent: bool (default true), bots: bool (default false), externalAcp: bool (default false) }`
- `mcp`: `{ namespace: "app.<slug>", tools: [{ name, description, inputSchema? }] }`
- GitHub install always pins exact 40-char commit SHA (`INV-03`). Code/manifest only on GitHub; user data stays in local host/Pen KV (`INV-02`).

## Contract 2: `window.goat` Runtime Bridge (v2)
1. `window.goat.storage`:
   - `get(key) -> Promise<string | null>` (backward compatible)
   - `getWithRev(key) -> Promise<{ value: string; rev: number } | null>`
   - `set(key, value, opts?: { expectedRev?: number }) -> Promise<{ rev: number }>` (returns `rev`; on mismatch throws `Error("conflict")` without overwriting — caller or helper writes conflict copy `conflict/<key>/<ts>` per `INV-07`)
   - `delete(key, opts?: { expectedRev?: number }) -> Promise<boolean>`
   - `keys(prefix?: string) -> Promise<string[]>`
   - `onChange(cb: (ev: { key: string; rev: number; op: "set" | "delete"; source: string }) => void) -> () => void`
2. `window.goat.composer`:
   - `attachChip(chip: { appId: string; kind: string; id: string; label: string; summary?: string; meta?: Record<string, unknown> }) -> Promise<void>`
3. `window.goat.tools` (Level 1 live tool relay):
   - `handle(name: string, fn: (args: unknown) => unknown | Promise<unknown>) -> () => void` (returns the unregister function)
   - Lets GOAT agents and bots call `app.<slug>.<name>` against the app frame that is mounted right now. `name` is the bare
     tool name from the manifest (`patch_layers`, not `app.goat_canvas.patch_layers`).
   - Wire over the frame's `MessageChannel`:
     - Shell -> Frame: `{ type: "goat.tool.call", callId, name, args }`
     - Frame -> Shell: `{ type: "goat.tool.result", callId, ok, value?, code?, message? }`
   - A handler that throws answers `ok: false` with the error's `code` (or `"tool_failed"`) and `message`.

## Contract 3: Layer Model & Atomic Patch Ops (`goat-canvas`)
```ts
export type LayerPatchOp =
  | { op: "insert"; parentId: string; index?: number; node: LayerNodeInput }
  | { op: "update_style"; nodeId: string; styles: Record<string, string | null> }
  | { op: "update_text"; nodeId: string; text: string }
  | { op: "update_attrs"; nodeId: string; attrs: Record<string, string | null> }
  | { op: "rename"; nodeId: string; name: string }
  | { op: "toggle"; nodeId: string; hidden?: boolean; locked?: boolean }
  | { op: "move"; nodeId: string; parentId: string; index?: number }
  | { op: "duplicate"; nodeId: string; parentId?: string | null }
  | { op: "delete"; nodeId: string }
  | { op: "create_component"; nodeId: string }
  | { op: "instantiate_component"; nodeId: string; parentId: string; index?: number }
  | { op: "detach_instance"; nodeId: string }
  | { op: "set_link"; nodeId: string; linkToArtboardId: string | null; transition?: "instant" | "fade" | "slide" };
```
Atomic batch apply + single Undo step + disallowed tags/CSS/external URLs stripped and reported in `dropped: string[]`.

### Ways to write an operation

`patch_layers` also takes these forms. `src/core/patch.ts` turns them into the operations above while the batch runs, so they
change nothing in the document format (`LoosePatchOp` in `src/core/types.ts`).

| Form | Meaning |
|---|---|
| `find` instead of `nodeId` | A whole name or text, or `{name?, text?, tag?, like?, in?, nth?}`, as it was before the batch. Several matches are refused with `ambiguous`, unless `all: true`. With `all`, copies in instances are left out, because they follow their master, and matches on several pages need `in`. `nth` counts inside one artboard or layer and needs `expectedRev`. For `insert` it names the parent |
| `nodeIds` instead of `nodeId` | The same change on 1 to 500 layers |
| `as: "b"`, later `@b` and `@b/<ID>` | The layer that an operation made or found, and the copy of an original layer in it, in `nodeId`, `nodeIds`, `parentId`, `linkToArtboardId`, `find.in` and `find.like` of later operations |
| `op: "update"` | Any of `name`, `text`, `styles`, `attrs`, `hidden`, `locked` and `linkToArtboardId` at once |
| `old` with `text` | Exchanges one part of a text. It has to occur exactly once. Only with `old`, `find` takes a part of a text |
| `op: "replace"`, `node` | New content in the place of a layer. Layers that read the same, or keep their tag, name and place, keep their ID. One with a link or state is only continued by its ID (`canvas-id` in `brief`) or the same content. Removing a component this way is refused |
| `op: "arrange"` | Artboards in rows of `columns` with `gap`, from `styles.left` and `styles.top`. `parentId` with a page ID means all of its artboards |
| `name`, `text`, `styles`, `attrs` on `duplicate` and `instantiate_component` | Applied to the new layer. In an instance they are overrides |
| `<use-layer>` in `html`, `{use, set?}` in a tree | A copy of a layer, or an instance if it is a master. `<set>` changes layers inside the copy. Not in `import_html` |

An operation that only copies from an artboard by `find` or
`<use-layer>` does not need the revision of that artboard.

### Wave 2 additions

The document type in this repository is `CanvasDoc`. Its v1 index, frame envelope, file versions and
storage keys are unchanged. The following fields are optional on a `LayerNode` in a frame and in the
tree form of `read_layers`. Existing files need no migration. Older writers render the concrete layers
but can drop unfamiliar metadata when saving. Use an updated writer to retain links.

| Field | Type | Meaning |
|---|---|---|
| `component` | `true` | This layer is the master. Its existing layer ID identifies the component. |
| `instanceOf` | `string` | Master ID on the instance root. |
| `sourceId` | `string` | Corresponding master-layer ID on each descendant of an instance. |
| `overrides` | `string[]` | Sorted local field names. The values remain on the layer or frame. |
| `linkToArtboardId` | `string` | Destination frame ID in the same document. |
| `transition` | `"instant" \| "fade" \| "slide"` | Presentation effect. Defaults to `"instant"` when linked. |

A layer can carry only one of the three component roles. Use `create_component` on an HTML container,
including a frame root. Use `instantiate_component` with that master ID and a destination container ID.
For a frame master, a page ID creates an artboard. The optional zero-based insertion index must be a
non-negative integer. Nested components and structural edits inside instances are rejected.

To override a field, apply a normal patch to the concrete instance layer ID. Keys include `text`,
`hidden`, `locked`, `name`, individual `styles.*` and `attrs.*` fields, and the two navigation fields
together. For example, changing the background sets `styles.background-color`. An absent value can
represent an explicit removal. A frame's width and height overrides use `styles.width` and
`styles.height`. The field-version map also tracks the role and navigation fields and
`overrides.<field>` markers. Detach by instance root ID. Deleting the master detaches surviving
instances. A local artboard deletion clears links to it. A missing remote destination is inert.

`set_link` takes an artboard ID or `null` to clear both navigation fields. The link is editor metadata.
It never becomes an external URL or an event handler in exported code.

## Contract 4: Everywhere ACP/MCP Surface
- Progressive disclosure (`INV-06`): default tool list exposes `goat_apps.discover({ query? })` + active app tools.
- `app.goat_canvas.*`: `read_guide`, `list_frames`, `read_layers`, `find_layers`, `patch_layers`, `mark_working`, `clear_working`, `read_selection`, `screenshot`, `read_code`, `comments`, `create_component`, `instantiate_component`, `list_components`, `reset_instance_overrides`, `arrange_layers`, `read_asset`, `list_tokens`, `patch_tokens`, `import_html`, `read_styles`, `measure_layers`, `list_fonts`, `patch_pages`.
- Permission gate (`INV-05`): local agent ON by default; bots and external ACP default OFF, toggled per app.


The two new tools have `readOnly: false`. Arguments are `{nodeId, expectedRev?}` and
`{nodeId, parentId, index?, expectedRev?}` respectively. They also work as operations in
`patch_layers`, where `expectedRev` belongs to the whole request. All three tools return
`{ applied, created, createdIds, ids?, changed, dropped, frames, rev, artboards?, summary }`. Conversion keeps the
original ID. Creation returns the new root in both `created` and `createdIds`. `ids` leads from the IDs that the caller
chose for new layers to the real ones, and `artboards` names what has become of each artboard
([Agents](ARCHITECTURE.md#agents)).

A numeric `expectedRev` covers one existing frame. A map must cover every directly referenced source
and parent frame and all existing frames changed indirectly, including through link removal. New
frames do not need a precondition. An incomplete map yields `invalid_args`. A stale revision yields
`conflict` and `currentRev`. Neither failure commits the prepared patch.
