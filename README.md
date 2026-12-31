# GOAT Canvas

Clean-room MIT HTML/CSS visual UI design canvas — runs standalone in any modern browser or inside **GOAT** (`minGoatVersion: 0.1.5`) as a Level 1 sandboxed app with optimistic revision sync, composer chips, and Everywhere ACP/MCP tools.

- **Real HTML & CSS artboards.** Every artboard renders inside its own Shadow DOM root and exports cleanly to React + Tailwind or inline-CSS HTML.
- **People and agents edit together.** Eight typed `app.goat_canvas.*` MCP tools let agents inspect, search, patch, screenshot (`1x`/`2x`/`3x`), export code, and comment live with visual pulse feedback.
- **Conflict recovery.** Optimistic revisioning (`expectedRev`, `0` on first create) with `keepConflict: true` preserves competing HTTP 409 writes under `conflict/<key>/<ms>` for one-click side-by-side restore or dismissal.
- **Zero network, single-file bundle.** `vite build` inlines all JS/CSS into a single `dist/index.html` (< 2 MiB, well under GOAT's 32 MiB cap) that runs under strict CSP (`default-src 'none'`).

---

## Standalone Quickstart

Requirements: **Node.js >= 22.18** and **pnpm**.

```sh
pnpm install
pnpm dev            # start local dev server
```

| Command | Purpose |
|---|---|
| `pnpm typecheck` | Strict TypeScript verification (`tsc --noEmit`) |
| `pnpm test` | Unit tests: core patch/sanitizer/codegen, storage & conflict recovery, MCP engine, stdio JSON-RPC integration, and bundle freshness |
| `pnpm build` | Builds single-file `dist/index.html` |
| `pnpm test:e2e` | Builds and runs Playwright Chromium E2E matrix (first run: `pnpm exec playwright install chromium`). Supports `PLAYWRIGHT_PORT=<port>` |
| `pnpm mcp -- --doc design.json --demo` | Starts the standalone stdio MCP server against a local canvas file |

> `dist/index.html` is committed because GOAT installs Level 1 apps directly from a pinned Git commit without executing a build step. Always run `pnpm build` before committing `src/` changes (`tests/bundle.test.ts` enforces exact parity).

---

## 1-Click GOAT Import (SHA-Pinned)

GOAT Apps v1 (`goat-app.json`) installs directly from GitHub pinned to an exact 40-character commit SHA (`INV-03`). Code and manifest come from GitHub; all design documents stay strictly local in GOAT Host KV storage (`INV-02`, `permissions.network: false`).

1. Open **GOAT** (`v0.1.5+`) → **Apps** → **Import from GitHub**.
2. Enter repository `goat-si/goat-canvas` and pin the desired 40-character commit SHA (or select a release tag resolved to its immutable SHA).
3. Review the manifest permissions (`storage`, `composerChip`, `localAgent`; `network`, `bots`, and `externalAcp` default OFF) and click **Install**.
4. Open **GOAT Canvas** from the **Right Dock**, **Rail**, or **Tab** slot.

---

## MCP Tools (`app.goat_canvas.*`)

All eight tools share one engine (`src/mcp/engine.ts`) and schema registry (`src/mcp/schemas.ts`, synced 1:1 with `goat-app.json`):

| Tool | `readOnly` | Purpose | Key Arguments |
|---|---|---|---|
| `list_frames` | `true` | List pages and artboard frames with geometry and `rev` | `pageId?` (`"all"` for every page) |
| `read_layers` | `true` | Read a layer subtree (`tree`) or sanitized inline `html` | `id`, `format?` (`"tree"\|"html"`), `depth?` (`0–48`) |
| `find_layers` | `true` | Search layers by text/name, tag, or frame | `query?`, `tag?`, `frameId?`, `limit?` (`1–200`) |
| `patch_layers` | `false` | Atomically apply patch ops as one undo step with optimistic `expectedRev` | `ops[]` (`insert`, `update_style`, `update_text`, `update_attrs`, `rename`, `toggle`, `move`, `duplicate`, `delete`), `expectedRev?`, `label?` |
| `read_selection` | `true` | Read currently selected frame/layer IDs (composer chips) | *(none)* |
| `screenshot` | `true` | Render PNG data URL of a frame or layer at `1x`, `2x`, or `3x` | `id`, `scale?` (`1\|2\|3`, default `1`) |
| `read_code` | `true` | Export clean React + Tailwind or inline-CSS HTML | `id`, `format?` (`"react"\|"html"`, default `"react"`) |
| `comments` | `false` | List, add, reply to, resolve, or reopen canvas comment pins | `action?` (`"list"\|"add"\|"reply"\|"resolve"\|"reopen"`), `id?`, `commentId?`, `body?`, `author?`, `pageId?`, `includeResolved?` |

`patch_layers` is all-or-nothing: any invalid op or stale `expectedRev` applies zero mutations and returns a structured `ToolError` (`invalid_args`, `not_found`, `conflict`, etc.). Successful calls return `{ applied, created, createdIds, changed, dropped, frames, rev, summary }`, where `dropped[]` lists any unsafe HTML/CSS stripped by the sanitizer.

### Agent Access Surfaces

| Surface | Transport |
|---|---|
| `window.goat.tools.handle` | GOAT Host live tool relay (`app.goat_canvas.*`, contract 2.3) |
| `window.__GOAT_APP_MCP__.call(name, args)` | Same-page scripts & E2E verification |
| `postMessage` JSON-RPC 2.0 (`tools/list`, `tools/call`) | Same-origin window or GOAT parent shell only |
| `node mcp-server/index.ts --doc design.json` | Stdio MCP server for IDEs & CLI agents (requires Node >= 22.18; Chrome/Chromium/Edge or `CHROME_PATH` for `screenshot`) |

```json
{
  "mcpServers": {
    "goat-canvas": {
      "command": "node",
      "args": ["/path/to/goat-canvas/mcp-server/index.ts", "--doc", "/path/to/design.json"]
    }
  }
}
```

---

## Studio controls

Open the command palette with ⌘K or Ctrl+K and choose **Import HTML**. The preview lists unsupported classes and
removed markup. Inline CSS and supported Tailwind utilities become editable layers at the chosen artboard width.

Use the lower-right minimap to pan. Toggle the dot grid from the zoom menu or with ⌘' or Ctrl+'. With a layer or
artboard selected, the Design panel offers 1×, 2× and 3× PNG and vector SVG exports. The Code tab shows React
and Tailwind or HTML. SVG represents supported shapes and text. For exact browser styling, use PNG.

## Storage Sync & Conflict Recovery

- **Inside GOAT:** Uses `window.goat.storage` with `getWithRev`, `onChange`, and optimistic `set(key, value, { expectedRev, keepConflict: true })` (including `expectedRev: 0` on first create). On HTTP 409 conflicts, the losing payload is preserved under `conflict/<key>/<ms>`.
- **Standalone browser:** Uses IndexedDB with identical revision rules and cross-tab `BroadcastChannel` sync (falling back to in-memory storage inside restricted sandboxes).
- **Recover text edits.** If a layer changes while you type, committing stores your draft as a conflict copy.
  Restore it beside the current artboard or discard it. Saved copies are available after reloading. Storage retains
  the latest 20 copies. If a draft cannot be saved, copy its text or retry before closing the tab.
- **Conflict & offline helpers (`src/storage/conflicts.ts`):** Provides `listConflictCopies`, `restoreConflictCopy` (non-destructive side-by-side or replace mode), `dismissConflictCopy`, and a bounded key-coalescing `OfflineWriteQueue` for replaying queued offline writes safely.

---

## Clean-Room Architecture

Written 100% from scratch under the MIT license with a strict one-way dependency DAG:

```text
src/core        Pure document model, sanitizer, patch engine, history, codegen (zero DOM/React)
   ▲
src/storage     GOAT bridge v2 adapter, IndexedDB/memory adapters, optimistic sync, conflict/offline recovery
src/renderer    Shadow DOM artboard renderer, camera controller, SVG-to-PNG snapshotter
src/mcp         Schema registry, hardened tool engine, JSON-RPC 2.0 handler, GOAT/postMessage bridge
   ▲
src/state       Editor store & session wiring
src/interaction 60fps pointer/drag engine, keyboard shortcuts, clipboard, chat composer chips
src/components  Top bar, toolbar, overlays, notices, comments
src/panels      Layers tree, Design inspector, Comments panel
   ▲
src/App.tsx     Root layout (Desktop, GOAT Right-Dock narrow, Mobile; Light & Dark themes)

mcp-server/     Standalone Node.js stdio MCP server reusing src/core + src/mcp directly
```

### Canvas Shortcuts

| Input | Action |
|---|---|
| `V` `H` `F` `R` `T` `C` | Select, Hand, Artboard, Box, Text, Comment |
| `Cmd/Ctrl + Z`, `Shift + Z` | Undo / Redo (3-way merge preserves agent edits) |
| `Cmd/Ctrl + C / X / V / D / A` | Copy, Cut, Paste (sanitized HTML), Duplicate, Select siblings |
| `Shift + 1` / `Shift + 2` | Fit all artboards / Fit selection |
| `Arrows` / `Shift + Arrows` | Nudge 1 px / 10 px (or reorder in flow) |
| `Space + drag` / Middle drag | Pan canvas |
| `Cmd/Ctrl + Enter` | Attach selection chip to GOAT Chat (or copy summary standalone) |

---

## License

[MIT](LICENSE) · Additional design docs: [Architecture](docs/ARCHITECTURE.md), [Platform Contracts](docs/M0-CONTRACTS.md).
