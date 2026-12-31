# 000 — goat-canvas flagship (B1–B6)

- Request / Class: C3, one work phase | Write scope: this repository only. Host code is out of scope.
- Done when: `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:e2e` exit 0 on the pushed head, light and dark
  inspected in real Chromium with zero console errors, `main` pushed.
- Research: inline below (attest `"record":"000_plan.md"`)

## Host facts that shape the design (read from the embedding host's artifact frame)

- Frame: `sandbox="allow-scripts allow-forms"`, opaque origin. No IndexedDB, localStorage, downloads or modal dialogs.
- CSP: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src blob: data:`.
  An external `/assets/*.js` is blocked, so `dist/index.html` must carry its script and style inline.
- Storage: 30 writes a minute, 256 KiB a value, 1,000 keys, 10 MiB in all. Errors arrive as `Error(code)`.
- An older bridge has only `get/set/delete/keys`, so `getWithRev`, `onChange`, `composer` and `tools` are each feature-detected.

## Wiring (one-way: core <- storage/renderer/mcp <- state <- interaction <- components/panels <- App)

| File | Action | Change | Verifier |
|---|---|---|---|
| `package.json`, `vite.config.ts`, `tsconfig.json`, `playwright.config.ts` | add | Scaffold. Single-file inline build plugin | `pnpm build` |
| `src/core/{types,ids,tree,css,html,sanitizer,patch,history,comments,pages}.ts` | add | Normalised immutable doc, a frame is a root layer sharing its ID, 9 ops, atomic, `dropped[]`, 3-way undo | `tests/core/*` |
| `src/core/{codegen,tailwind,baseline,seed,records}.ts` | add | React+Tailwind and inline HTML export, per-tag baseline shared by renderer and export, demo, storage records | `tests/core/codegen` |
| `src/storage/{types,goat,indexeddb,memory,select,sync}.ts` | add | Adapters + `DocSync` (per-frame keys, expectedRev, conflict copy, write budget) | `tests/storage/*` |
| `src/renderer/{frameRenderer,camera,cameraController,snapshot}.ts` | add | Shadow root per frame, ID-keyed patching, camera, PNG | unit + e2e |
| `src/state/{editor,useEditor}.ts` | add | One external store, selection, history, pulses | e2e |
| `src/interaction/{overlay,gestures,pointerEngine,keyboard,textEdit,clipboard,geometry,drop}.ts` | add | RAF gestures, DOM-only while moving, one patch on release | e2e commit counter |
| `src/mcp/{schemas,engine,bridge}.ts` | add | 8 tools on one engine: `window.goat.tools.handle`, `__GOAT_APP_MCP__`, `postMessage` JSON-RPC | `tests/mcp/*`, e2e |
| `mcp-server/{index,stdio,fileHost,chromeShot}.ts` | add | stdio server on the same engine with a file document. `screenshot` uses an installed Chrome, `read_selection` answers empty with `live: false` | test through the official SDK client |
| `src/components/*`, `src/panels/*`, `src/styles/*` | add | Toolbar, stage, action bar, pins, layer tree, inspector, comments | e2e + visual pass |
| `goat-app.json` | update | `inputSchema` for each tool, equal to `src/mcp/schemas.ts` | manifest test |
| `examples/openpeach-level2/goat-app.json` | add | Level 2 `lazy_stdio` manifest | manifest test |
| `docs/M0-CONTRACTS.md` | update | Contract 2.3 `window.goat.tools.handle` | read |

| Guard / Error path | Trigger | Proof |
|---|---|---|
| Atomic batch | one bad op in a batch | doc reference unchanged, `PatchError` names the op index |
| Stale agent write | `patch_layers` with an old `expectedRev` | `conflict`, nothing applied |
| Storage conflict (INV-07) | `set` rejects with `conflict` | `conflict/<key>/<ts>` holds the local value, remote adopted, notice shown |
| Remote change while clean | `onChange` | adopted without reload, changed layers pulse, undo keeps the remote edit |
| Hostile content | script, `on*`, `javascript:`, `url(http…)`, `image-set("…")`, CSS escapes | absent from the tree and listed in `dropped[]`; e2e sees no external request |
| Stored record is hostile or broken | bad JSON or shape | sanitised on load, unreadable record skipped and reported, never overwritten |
| No storage at all | sandbox without a bridge | memory adapter, status says "Not saved" |
| Write budget | more than 24 writes in 60 s | later saves are delayed and coalesced |

## Audit amendments (round 1: GO-WITH-FIXES, 12 blockers, all folded in)

| # | Amendment | Proof |
|---|---|---|
| 1 | The inline plugin writes `\\x3C!--`, throws on an unmatched tag or a leftover asset, and parses the result | build |
| 2 | e2e serves the built page with the host's exact CSP in `sandbox="allow-scripts allow-forms"`, with and without a bridge. `webServer` builds first | e2e `embedded` |
| 3 | Text copy: async clipboard, then `execCommand`, then a dialog with selectable text. PNG without download rights opens an in-app preview. Success is announced only after success | e2e `embedded` |
| 4 | Bridge v2 means `getWithRev` exists. Otherwise last-write-wins mode, named in the status line. `keys` is always filtered by prefix locally | storage tests, v1 mock |
| 5 | `expectedRev: 0` means "must not exist" (assumption about the v2 host, stated in the README). Revisions continue after delete. Seed only after a successful empty listing. A conflict with a missing remote keeps the copy and removes the artboard | storage tests |
| 6 | Artboard `rev` is outside history, rises on undo, and becomes `max(local, remote) + 1` when adopted content differs. `expectedRev` is a number for a one-artboard batch, or a map by artboard ID. A number with a wider batch is refused | engine tests |
| 7 | `parentId` is authoritative, `children` are repaired after each merge, `styles` and `attrs` merge per key. Randomised invariant test | history tests |
| 8 | Moves between artboards write the destination first. A layer ID found in two artboards stays where the higher `rev` is, ties by artboard ID | sync tests |
| 9 | The index lists `deletedFrames` before their keys go, and load finishes the job. A damaged index is copied to `conflict/` first. An unreadable artboard keeps its index entry. Comments of a deleted artboard are kept and hidden, so undo restores them | sync tests |
| 10 | Per key: events during a write wait, then a known `rev` or equal value is ignored. An event over unsaved edits lets the save meet the conflict path | sync tests |
| 11 | Budget counts sets, deletes and conflict copies. `rate_limited` backs off and stays unsaved. Size and quota errors show a lasting status. Remote is adopted only after the copy is stored. The newest 20 conflict copies are kept. Page-hide flush is best effort | sync tests |
| 12 | `postMessage` is accepted from the same window, or from `window.parent` only when `window.goat` exists. Replies go to that source only. No live relay | e2e, unit |

Notes taken: commits are counted through the DevTools hook with a control action, artboard edge cases are defined in the patch tests,
wheel behaviour is reported to the requester.

## Lanes

| Lane | Handle | Answer |
|---|---|---|
| Best practice: rasterising and zoom input | explorer "Research best practice rasterise/zoom" | `data:` SVG URL for PNG export. No certain wheel test exists, so guess once per gesture and offer a setting. `will-change` only while zooming |
| Counter-evidence: sanitiser bypasses | explorer "Research sanitiser counter-evidence" | A `url(` denylist misses `image-set("https://…")` and SVG presentation attributes. Use function and property allowlists |

## Sources

| ID | Source | Opened | Supports |
|---|---|---|---|
| S1 | https://groups.google.com/a/chromium.org/g/blink-dev/c/JpA2vmA9XT8 | opened 2026-12-31 | data URLs with foreignObject do not taint a canvas |
| S2 | https://developer.mozilla.org/en-US/docs/Web/API/Element/mousewheel_event | opened 2026-12-31 | 120 per notch is a hint, not a rule |
| S3 | https://developer.chrome.com/blog/re-rastering-composite | opened 2026-12-31 | `will-change: transform` keeps a blurry bitmap |
| S4 | https://drafts.csswg.org/css-images-4/ | opened 2026-12-31 | a bare string in `image-set()` is a URL |
| S5 | https://rustsec.org/advisories/RUSTSEC-2026-0213 | opened 2026-12-31 | `<set>` and `<animate>` can write `javascript:` into `href` |
| S6 | https://html.spec.whatwg.org/multipage/parsing.html | opened 2026-12-31 | serialised output may parse differently, so export needs its own writer |

## Alternatives

- Tree of nested objects versus a flat ID map: the flat map makes every op, diff and remote merge O(changed). Chosen.
- One storage key for the document versus one per artboard: one key would put every pair of concurrent edits in conflict and
  exceed 256 KiB sooner. Per artboard and per comment chosen, the page index only holds names and order.
- Snapshot undo versus record diffs with a 3-way merge: snapshots would silently revert an agent's edit. Diffs chosen.
- `innerHTML` plus a DOM sanitiser versus building nodes from a checked tree: the second has no parser differential and
  also runs in Node for the stdio server. Chosen.

## Decisions changed

| Decision | Before | After | Caused by |
|---|---|---|---|
| CSS values | reject `url(` and a few words | allowlist of functions and properties, every value and every SVG presentation attribute, no `var()` or `--*` | S4 |
| Data images | any `data:image/` | base64 PNG, JPEG, GIF, WebP, AVIF only | counter-evidence lane |
| SVG | drop `script` | also drop SMIL, `foreignObject`, `feImage`, `style`; `href` only `#id` | S5 |
| Links | render `href` | kept in the document and export (`http`, `https`, `mailto`, `#`), never set on the canvas element | counter-evidence lane |
| Export | generic serialiser | own writer over the checked tree, test that it tokenises back to the same tree | S6 |
| Plain wheel | always zoom | notched wheel zooms, trackpad pans, pinch and Ctrl/Cmd zoom, setting to override | S2 |

## Done

- Pending
