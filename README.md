# GOAT Canvas

Clean-room MIT HTML/CSS visual UI design canvas — runs standalone in any modern browser or inside **GOAT** (`minGoatVersion: 0.1.5`) as a Level 1 sandboxed app with optimistic revision sync, composer chips, and Everywhere ACP/MCP tools.

- **Real HTML & CSS artboards.** Every artboard renders inside its own Shadow DOM root and exports cleanly to React + Tailwind or inline-CSS HTML.
- **People and agents edit together.** Typed `app.goat_canvas.*` MCP tools let agents inspect, search, patch, draw, export code, and comment live with visual pulse feedback. Reads that name no size answer in at most 4,000 characters. Exports of code, and of tokens as CSS, are always whole.
- **Conflict recovery.** Optimistic revisioning (`expectedRev`, `0` on first create). If two windows edit one artboard at the same time, text, styles, attributes and new layers of both stay. If an agent has set the same thing as a person, the person's value stays and undo leads back to the other one. For everything else, also if two people set the same thing, the person's version is kept under `conflict/<key>/<ms>` for one-click side-by-side restore or dismissal.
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

All tools share one engine (`src/mcp/engine.ts`) and schema registry (`src/mcp/schemas.ts`, synced 1:1 with `goat-app.json` and standard MCP annotations):

| Tool | `readOnly` | Purpose | Key Arguments |
|---|---|---|---|
| `read_guide` | `true` | Read curated Markdown authoring guides on demand | `topic` (`"canvas-instructions"\|"short-edits"\|"tokens-and-themes"\|"components-and-overrides"\|"tailwind-and-export"\|"layout-and-typography"`) |
| `list_frames` | `true` | List pages and artboard frames with geometry, `rev`, and freshness hash | `pageId?` (`"all"` for every page), `cursor?`, `full?` |
| `read_layers` | `true` | Read a page, artboard or layer. Large ones come as an `outline`, one line a layer | `id`, `format?` (`"outline"\|"brief"\|"tree"\|"html"`), `depth?` (`0–48`), `styles?`, `drawings?`, `maxChars?`, `cursor?` |
| `find_layers` | `true` | Search layers by text/name, tag, same drawing, or resolved CSS styles with `byFrame` breakdown | `query?`, `tag?`, `like?`, `styleFilters?`, `frameId?`, `limit?` (`1–200`) |
| `patch_layers` | `false` | Apply patch ops as one undo step with optimistic `expectedRev`. Each artboard is saved as a whole or not at all | `ops[]` ([16 operations](docs/M0-CONTRACTS.md#contract-3-layer-model--atomic-patch-ops-goat-canvas), optional `parseTailwind` on `insert`), `expectedRev?`, `label?` |
| `create_component` | `false` | Mark a layer or artboard as a master in place | `nodeId`, `expectedRev?` |
| `instantiate_component` | `false` | Create a linked instance in a container or on a page | `nodeId` (master), `parentId`, `index?`, `expectedRev?` |
| `mark_working` | `true` | Show a person which layers an agent is at work on, before a longer job | `nodeIds[]`, `label?`, `ttlMs?` |
| `clear_working` | `true` | Take these marks away again | `nodeIds?` |
| `read_selection` | `true` | Read currently selected frame/layer IDs (composer chips) | `full?` |
| `screenshot` | `true` | Draw a layer, an artboard, a part of it, or several on one sheet as PNG | `id` or `ids[]`, `scale?` (`0.1–3`), `maxWidth?`, `region?`, `pad?`, `unless?` |
| `read_code` | `true` | Export React+Tailwind, React inline-style, HTML fragment, standalone HTML, or `@theme` CSS | `id?`, `format?` (`"react"\|"react-inline"\|"html"\|"html-standalone"\|"theme-css"`), `includeNodeIds?` |
| `read_asset` | `true` | Export vector SVG, a clickable prototype of a page, or the whole document, up to 30,000 characters | `format` (`"svg"\|"prototype-html"\|"canvas-json"`), `id?` |
| `comments` | `false` | List, add, reply to, resolve, or reopen canvas comment pins | `action?` (`"list"\|"add"\|"reply"\|"resolve"\|"reopen"`), `id?`, `commentId?`, `body?`, `author?`, `pageId?`, `includeResolved?` |
| `list_components` | `true` | List components with place, number of instances and the names of the texts inside | *(none)* |
| `reset_instance_overrides` | `false` | Give an instance, or one layer in it, back to its component | `nodeId`, `fields?`, `expectedRev?` |
| `arrange_layers` | `false` | Align, distribute or tidy up artboards or absolute layers, from where they are drawn | `nodeIds[]`, `mode`, `gap?`, `expectedRev?` |
| `list_tokens` | `true` | List design tokens (`Color`, `Spacing`, `Radius`, `Font`) as JSON, `:root` CSS, or Tailwind `@theme` CSS | `prefix?`, `format?` (`"json"\|"css"\|"tailwind"`), `includeUsage?` |
| `patch_tokens` | `false` | Upsert, rename, or delete tokens (with optional `replaceWith`) as one undo step, using `expectedTokenHash` | `ops[]` (`upsert\|rename\|delete`), `expectedTokenHash?`, `label?`, `overrideLocked?` |
| `import_html` | `false` | Convert sanitized plain HTML+Tailwind (`<= 512 KiB`, no JSX expressions) into canvas layers | `parentId`, `html`, `index?`, `viewportWidth?`, `expectedRev?`, `label?` |
| `read_styles` | `true` | Read effective cascaded styles for 1–100 layers with `$token` expansion and `notFound[]` | `ids[]`, `properties?` |
| `measure_layers` | `true` | Measure live DOM or estimated bounds, `textContent`, component metadata, and `rev` for 1–100 layers | `ids[]`, `fields?` |
| `list_fonts` | `true` | Inspect loaded browser fonts, built-in stacks, and document-used families, reporting `missing[]` non-fatally | `familyNames?` |
| `patch_pages` | `false` | Create, rename, reorder (full permutation), or delete pages as one undo step (`force: true` for non-empty) | `ops[]` (`create\|rename\|reorder\|delete`), `expectedRev?`, `label?` |

If an op of `patch_layers` is invalid or an `expectedRev` is stale, nothing is applied and the answer is a structured `ToolError` (`invalid_args`, `not_found`, `conflict`, etc.). Successful calls return `{ applied, created, createdIds, ids?, changed, dropped, frames, rev, artboards?, summary }`, where `dropped[]` lists any unsafe HTML/CSS stripped by the sanitizer. A change of more than 20 layers answers `changedTotal` instead of `changed`. `found` and `copiedIds` name the layers that `find` and `duplicate` led to, and `notes` what is worth knowing.

Several agents can work on one document at once. A tool that changes something answers after the change is in the shared
storage. If someone else stored first, the same operations run again on the newer version.

- **Use the IDs from the answer.** An ID that an agent chooses for a new layer gets a random ending, so that two agents never
  choose the same one. `ids` leads from the chosen IDs to the real ones. Within the same call the chosen ID works.
- **Each artboard is saved on its own.** What is saved stays. If not all of a change could be saved, the answer is `partly_saved`, and
  `artboards` names each one as `stored`, `conflict`, `unknown`, `refused` or `not_tried`. The operations for `not_tried` can be sent again,
  with the IDs from the answer.
- **`conflict`** carries `currentRev` and means that nothing was applied. A named revision no longer holds, the layer is gone, or
  someone else has just changed the same thing.
- **Tokens and pages** are saved in the same way. If only a part of the artboards has the new name of a token, the old name stays in the
  list. The answer names it, and a `delete` with `replaceWith` finishes the change.
- **`unconfirmed`** comes when the storage has not confirmed a write within 10 seconds. Read the artboard once more before you send
  the change again. If that answer has a `warning`, the storage is still not sure, so read again a little later.
- **`split_needed`** means that artboards need each other, for example two new ones with links to each other. Nothing was applied, and
  the answer says how to split the change.

See [Agents](docs/ARCHITECTURE.md#agents) for all answers.

Both component tools return the same patch result. Send the master ID as `nodeId` and read the
instance ID from `createdIds[0]`. For a guarded cross-artboard edit, pass an `expectedRev` map
covering the source, the destination and any existing artboard changed by propagation. Use
`list_frames` with `pageId: "all"` to get their revisions. See the [v1 schema changes](docs/M0-CONTRACTS.md#wave-2-additions).

### Edits in few characters

An op can name its layer by what it shows (`find`), so most edits need no read before them. One call can copy a screen and
change the copy, and HTML can use a layer again that the document already has:

```json
{ "ops": [
  { "op": "duplicate", "find": "Checkout", "as": "b", "name": "Checkout, error", "styles": { "left": 1520 } },
  { "op": "update", "find": { "name": "Title", "in": "@b" }, "text": "Payment failed" },
  { "op": "insert", "parentId": "@b", "node": { "html": "<footer><use-layer name=\"Help link\" in=\"Home\"/></footer>" } }
] }
```

`read_guide({ topic: "short-edits" })` has the rest. `node scripts/agent-cost/measure.ts` measures five everyday tasks against
an older version and checks that both leave the same design behind (`--pixels` compares every pixel).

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

Use **한국어** or **EN** in the top bar to change the editor language and the default language for
starter templates. Choosing a different language in the gallery changes the templates only. These
preferences stay in this browser. In a sandbox without local storage they last for the current visit.

Open the command palette with ⌘K or Ctrl+K and choose **Import HTML**. The preview lists unsupported classes and
removed markup. Inline CSS and supported Tailwind utilities become editable layers at the chosen artboard width.

Use the lower-right minimap to pan. Toggle the dot grid from the zoom menu or with ⌘' or Ctrl+'. With a layer or
artboard selected, the Design panel offers 1×, 2× and 3× PNG and vector SVG exports. The Code tab shows
React + Tailwind, HTML and the document's Tailwind theme. SVG represents supported shapes and text.
For exact browser styling, use PNG.

### Share values with tokens

1. Under **Design → Tokens**, click **+** and choose **Color**, **Spacing**, **Radius** or **Font**.
   Enter a name and a CSS value, then click **Add**. For example, a color named `brand` with value
   `#0b6b45` can also be referenced as `$color-brand` in another token.
2. Select a layer and click a binding such as **Fill**, **Text**, **Border**, **Gap** or **Padding**.
   Editing the token previews the change across artboards. Press Enter to commit or Escape to cancel.
   Rename it in place to update references, including those in components, as one undo step. To delete
   a token, replace its bindings and aliases first.
3. For a text layer, check **Contrast** for the ratio and AA and AAA results at the rendered text size.
   Background images, gradients and effects can prevent a reliable reading.
4. Select **Code → @theme** to copy or save `theme.css` for Tailwind v4. This works with no selection.
   The `read_code` MCP tool continues to export React + Tailwind and HTML.

### Reuse a component

1. Select an artboard or group and press **⌘⌥K** or **Ctrl+Alt+K**. **Create component** is also available
   on right-click, in the Inspector and in the command palette.
2. Choose **Place in** and **Create instance**. An artboard master can also become a new linked artboard.
   To insert into a specific container, select it and search for **Insert instance of** in the command palette.
3. Select the instance. In **Overrides**, choose a layer to change its text or visibility. Use **Fill** to
   change its background. Master edits continue to update fields you have left alone.
4. Choose **Go to master component** to edit the source. **Detach instance** keeps the current appearance
   and lets you reorganize its layers independently. Components cannot nest.

React + Tailwind exports share one function per referenced master. HTML exports contain the visible layers.

### Edit fills and effects

Choose **Gradient** under **Fill**, then **Linear** or **Radial**. Drag a stop on the strip or focus it
and use the arrow keys. **Add stop** splits the widest interval. **Reverse** mirrors all the stops.
For a linear gradient, enter the angle in degrees.

Under **Stroke and corners**, use **Set each corner** to edit the four radii independently. Stack inner
and outer shadows under **Shadow**. **Layer blur** softens the selection and **Backdrop blur** softens
what shows through it. Drag a numeric label for a live preview. Release to commit one change or press
Escape to cancel.

### Adjust layout and try a prototype

Select a flex container and drag a spacing grip to edit padding or the gap. Zoom in if the grips would
overlap the resize handles. Shift snaps to 8 px increments. Alt mirrors padding to the opposite side.
Pick a position in the 3 × 3 grid to align the contents.

Select at least three artboards or free layers. **Distribute across** and **Distribute down** equalize
gaps along one axis. **Auto tidy-up** uses the wider or taller span, centers items across that direction
and leaves at least 16 px between them. For a single flex row or column, select all its items to space
them along the flow. Tidy also centers them across the flow. Undo restores the arrangement in one step.

Select a layer, choose an artboard under **Prototype → Link to**, then choose **Instant**, **Fade** or
**Slide**. **No destination** removes the link. **Present** starts on the selected artboard or the first
visible one on the page. Choose **Fit** or **100%** to inspect the design at its actual size. Click a blank
area to flash the links or press **H** to keep them visible. Left and right step through artboards, and
Escape returns to editing. Press **?** for shortcuts in English and Korean.

To share a walkthrough, click the download button in Present or select a layer and choose
**Export Interactive Prototype (.html)** under **Export**.
Open `prototype.html` in a browser, even offline. The file starts at the first visible artboard on the
current page. It includes that page's other visible artboards, local links, transitions, arrow navigation
and link hints. Links to other pages and external websites stay out of the file. A sandboxed host may
offer the HTML as selectable text to save yourself.

## Storage Sync & Conflict Recovery

- **Inside GOAT:** Uses `window.goat.storage` with `getWithRev`, `onChange`, and optimistic `set(key, value, { expectedRev, keepConflict: false })` (including `expectedRev: 0` on first create). On HTTP 409 conflicts, text, styles, attributes and new layers go on top of the newer version. For any other edit of a person Canvas writes `conflict/<key>/<ms>`.
- **Standalone browser:** Uses IndexedDB with identical revision rules and cross-tab `BroadcastChannel` sync (falling back to in-memory storage inside restricted sandboxes).
- **Open text editors.** Words that you are still typing are not stored yet, and the status says "Unsaved changes". They are stored
  when you leave the text, and when the page is hidden, loaded again or closed. The editor stays open when you come back. If
  someone else has changed the text meanwhile, your words wait in the editor until you leave it, and the status says so. If the
  window crashes, the words are lost. When a page is loaded again or closed right after a key, the browser can be faster than the save.
- **Text edits.** Changes of others do not close or change an open text editor. Your words replace what an agent has set meanwhile. If another person has changed the text, or if the layer was deleted, committing stores your draft as a conflict copy. So does loading the page again or closing it while the editor is open.
  Restore it beside the current artboard or discard it. Saved copies are available after reloading. They stay
  until you restore or discard them. If a draft cannot be saved, copy its text or retry before closing the tab.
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
| `Cmd/Ctrl + Alt + K` | Create component |
| `Cmd/Ctrl + Enter` | Present |
| `H` in Present | Show or hide link hints |
| `?` | English and Korean keyboard shortcuts |
| `Cmd/Ctrl + Shift + Enter` | Attach selection chip to GOAT Chat (or copy summary standalone) |

---

## License

[MIT](LICENSE) · Additional design docs: [Architecture](docs/ARCHITECTURE.md), [Platform Contracts](docs/M0-CONTRACTS.md).
