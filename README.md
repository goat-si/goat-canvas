# GOAT Canvas

Clean-room MIT HTML/CSS visual UI design canvas and the #1 official flagship app for the **GOAT Apps Platform**.

- **Standalone Mode:** Runs directly in any browser with `IndexedDB` persistence.
- **GOAT Embedded Mode:** 1-click SHA-pinned GitHub Import into GOAT 2 (`window.goat.storage` with optimistic `expectedRev` + `onChange` live push, `window.goat.composer.attachChip`, and Everywhere ACP/MCP tools under `app.goat_canvas.*`).
- **Architecture:** UI = Web (HTML/TS); Engine = Polyglot-ready (Pure Web/TS for `goat-canvas`, with the same `goat-app.json` contract supporting Rust-Wasm and Level 2 Sidecar MCP apps).
