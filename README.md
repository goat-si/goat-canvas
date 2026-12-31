# GOAT Canvas

A design canvas whose artboards are real HTML and CSS. It runs in any browser, and inside GOAT it is the first official app
of the GOAT Apps Platform. MIT licensed and written from scratch.

- **What you draw is what you ship.** Each artboard is a real page in its own shadow root. Copy it as React + Tailwind or HTML.
- **People and agents edit the same canvas.** Eight tools let an agent read, change and look at a design. What it changed lights up.
- **Two writers never lose work.** Undo keeps the other side's edits. If two people change one artboard at once, both versions stay.

## Start

```sh
pnpm install
pnpm dev            # open the printed address
```

| Command | What it does |
|---|---|
| `pnpm typecheck` | TypeScript |
| `pnpm test` | Unit tests: patch engine, sanitizer, undo, export, storage, tools |
| `pnpm build` | Writes `dist/index.html`, one file that holds everything |
| `pnpm test:e2e` | Builds, then drives the built page in Chromium. First time: `pnpm exec playwright install chromium` |

`dist/index.html` is committed, because GOAT installs an app from a commit and does not build it. Run `pnpm build` before you
commit a change to `src/`. `pnpm test` fails when the two do not match.

## On the canvas

| Input | Action |
|---|---|
| Click, Shift click, drag on empty space | Select one, several, or everything in the rectangle |
| Double click, or Enter | Edit text in place |
| Drag | Move a layer to a new place in the flow, or a free layer to a new position |
| Handles | Resize, change padding (Alt: both sides) and gap |
| Wheel | A mouse wheel zooms, a trackpad scrolls, pinch or Cmd/Ctrl + wheel zooms. The zoom menu can fix one of them |
| Space + drag, middle button | Move around |
| Cmd/Ctrl + Z, Shift + Z, C, X, V, D, A | Undo, redo, copy, cut, paste, duplicate, select siblings |
| Arrows, Shift + arrows | Nudge by 1 or 10 px. In the flow, swap with the neighbour |
| Escape | Cancel a drag, or select the parent |
| V H F R T C | Select, move around, artboard, box, text, comment |
| Shift + 1, Shift + 2 | Fit all, fit the selection |
| Cmd/Ctrl + Enter | Send the selection to GOAT Chat. Outside GOAT it is copied as text |

You can paste HTML. Scripts, event handlers, external addresses and other unsafe parts are removed, and the canvas says which.

## Agents

| Door | For |
|---|---|
| `window.goat.tools.handle` | GOAT agents and bots, on the canvas that is open now ([contract 2.3](docs/M0-CONTRACTS.md)) |
| `window.__GOAT_APP_MCP__.call(name, args)` | Scripts and tests in the same page |
| `postMessage` with JSON-RPC 2.0 (`tools/list`, `tools/call`) | The page itself, and GOAT as its parent. Other pages are ignored |
| `node mcp-server/index.ts --doc design.json` | IDEs and command line agents, on a document file |

```json
{ "mcpServers": { "goat-canvas": { "command": "node", "args": ["/path/to/goat-canvas/mcp-server/index.ts", "--doc", "/path/to/design.json"] } } }
```

Tools: `list_frames`, `read_layers`, `find_layers`, `patch_layers`, `read_selection`, `screenshot`, `read_code`, `comments`.
`patch_layers` applies all of its ops or none, as one undo step. Send the `rev` you read as `expectedRev`: if the artboard has
changed since, nothing is applied and the answer is `conflict`. The stdio server needs Node 22.18 or later, and an installed
Chrome, Chromium or Edge for `screenshot`. It works on its own file, not on a canvas that is open in a browser.

## Storage

Inside GOAT, designs are stored through `window.goat.storage`. In a browser tab they are stored in IndexedDB, and open tabs
follow each other. Nothing is sent over the network.

A write names the revision it is based on (`expectedRev`, `0` for a key that must not exist yet). When someone else was faster,
the local version is kept under `conflict/<key>/<time>`, the other version is shown, and a notice offers to put yours next to it.
The newest 20 copies are kept.

## Examples

`examples/openpeach-level2/goat-app.json` shows the manifest of a Level 2 app: a local tool that GOAT runs as an MCP sidecar
(`lazy_stdio`: started on the first call, stopped when idle).

More: [architecture](docs/ARCHITECTURE.md), [platform contracts](docs/M0-CONTRACTS.md), [license](LICENSE).
