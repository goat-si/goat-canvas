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
  | { op: "delete"; nodeId: string };
```
Atomic batch apply + single Undo step + disallowed tags/CSS/external URLs stripped and reported in `dropped: string[]`.

## Contract 4: Everywhere ACP/MCP Surface
- Progressive disclosure (`INV-06`): default tool list exposes `goat_apps.discover({ query? })` + active app tools.
- `app.goat_canvas.*`: `list_frames`, `read_layers`, `find_layers`, `patch_layers`, `read_selection`, `screenshot`, `read_code`, `comments`.
- Permission gate (`INV-05`): local agent ON by default; bots and external ACP default OFF, toggled per app.
