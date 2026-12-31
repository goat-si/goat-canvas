# GOAT Canvas production integration

The editor and the stdio server share the v1 document format. This plan covers the five production branches, their integration and the checks run before publishing the single-file app.

## Wiring

| File | Change | Verifier |
|---|---|---|
| main from edf8ea9 | Merge 5ea5853, 675f921, 7a16807, ebc1696, 066dcc9 serially. Only generated HTML required conflict resolution | git log --first-parent --format='%h %p' -5 |
| src/core/records.ts, src/storage/sync.ts, mcp-server/fileHost.ts | Optional v1 tokens from CanvasDoc through sanitized index on write and read, dirty detection, merge by key, delete, load and remote adoption. No unchanged-index rewrite. Stop retrying unchanged refused index | pnpm exec vitest run tests/storage tests/mcp |
| src/renderer/frameRenderer.ts, snapshot.ts | Resolve styles and invalidate when tokens alone change. Replay remaining shorthand after corner removal, preserve exports and preview restore | pnpm exec vitest run tests/renderer |
| src/components/ImportDialog.tsx, insert.ts | One importHtml result at target width and doc tokens for preview, dropped entries and root insertion. Remove readHtml. Preserve invalid source handling and undo | pnpm exec vitest run tests/ui tests/core |
| src/core/geometry.ts, src/core/rects.ts, src/interaction/snapGuides.ts | Share axis and gap math while retaining pixel rounding, locked and flow behavior, snap threshold and redlines | pnpm exec vitest run tests/interaction tests/ui tests/core |
| src/App.tsx, TopBar.tsx, ExportSection.tsx | Collapsible minimap with teardown, grid in zoom menu and keyboard shortcut, PNG scales and clean SVG controls | PLAYWRIGHT_PORT=4197 pnpm test:e2e |
| src/app/session.ts, src/state/editor.ts, src/storage/conflicts.ts | Discover valid frame copies at load, restore against latest doc with undo and non-overlap, dismiss only after the restored frame is confirmed persisted. Preserve copy on undo, save failure, deletion and retry. Deduplicate same-key copies and verify no duplicate after reload | pnpm exec vitest run tests/ui tests/storage |
| src/interaction/textEdit.ts, src/panels/inspector/TypeSection.tsx | Capture starting doc and text version per draft. Separate Escape cancellation from remote-delete shutdown. On competing edit preserve both versions through DocSync and show a retryable notice. Cover inline and Inspector drafts for competition, deletion, retry, unmount and Escape | PLAYWRIGHT_PORT=4197 pnpm test:e2e |

## Lanes
| Lane | Handle | Answer |
|---|---|---|
| Recovery | explorer Canvas conflict recovery contracts | Check persistence before dismissal and use the copy key |
| Index | explorer Canvas index propagation | Include tokens in dirty comparisons and remote adoption |
| UI | explorer Canvas geometry and import compatibility | Share geometry math, preserve tool semantics |

## Sources

Paths and lines refer to the merged baseline 3879501.

| ID | Source | Opened | Supports |
|---|---|---|---|
| S1 | src/storage/sync.ts:265-278 | opened 2026-12-31 | index dirty short circuit |
| S2 | src/storage/conflicts.ts:198-208 | opened 2026-12-31 | restore deletes early by default |
| S3 | src/panels/inspector/TypeSection.tsx:30 | opened 2026-12-31 | text key remounts input |
| S4 | src/core/importHtml.ts:561-571 | opened 2026-12-31 | checked root and dropped list |
| S5 | src/interaction/canvasView.ts:98-129 | opened 2026-12-31 | minimap subscriptions |

## Alternatives
- Replacing the document snapshot after asynchronous restore loses unrelated edits. Apply the recovered frame to the latest state instead.
- Unifying all snap policies would change how centers match edges. Share coordinate primitives.

## Decisions changed
| Decision | Before | After | Caused by |
|---|---|---|---|
| Restore | default dismissal | persist first | S2 |
| Inspector | uncontrolled keyed field | stable draft with version | S3 |

## Counter-evidence
- The sync merge already protects committed edits. The controlled and inline drafts have yet to enter that merge when a remote update arrives.

## A-Gate amendments
- P1 recovery: a restore stays in the conflict list until its inserted frame is observed as saved. Undo or save failure leaves the copy and offers retry. The same `copyKey` is idempotent.
- P1 409 copies: if a host returns a `conflictKey`, verify that stored key and use it as the one recovery record. Do not create a second local record for the same source/value. Reload lists each valid source/timestamp once.
- P1 drafts: `Escape` is an explicit cancel. Remote document replacement and node deletion use a separate abort path that keeps the typed text as a conflict draft and exposes retry.

## Verification and delivery
1. Integrate and run focused regression checks. Preserve pre-existing tests and repair obsolete UI assumptions with current, behavior-specific assertions.
2. Build the single-file dist/index.html after wiring, check 2 MiB limit, run pnpm typecheck, pnpm test, SYNC_SEEDS=1000 pnpm exec vitest run tests/storage/sync.random.test.ts and PLAYWRIGHT_PORT=4197 pnpm test:e2e. Check both themes at 1440×900 and 440×820 in real Chromium for the minimap, palette, import, Code tab, clipping and errors.
3. Independent high-effort C-Gate for the final diff, fix P0/P1, run fresh gates after changes, verify tracked bundle, push exact reviewed head to origin/main, check Actions and return proof.

Design amendment for wp2: align the editor shell and controls with the stock GOAT 2 light and dark palettes, Korean and English type at 12px or larger, 1.5px geometric glyphs, high-density hairlines, keyboard focus, reduced motion and neutral defaults. Preserve canvas art, opaque popovers, sheet navigation, and visible failure signals.

## C-Gate amendments round 2
- Persist `restoredFrom` on side-by-side frames and compare page, position, dimensions and sanitized content before dismissing the original copy. A changed restored frame keeps the original available.
- Keep one draft `ConflictCopies` writer per draft ticket. A response-loss retry re-reads the same key and accepts an identical value before allocating a new timestamp.
- A merged token map above 1,000 entries stays visible in memory and reports an unsaved error. It is never truncated by a save attempt.
- Final QA checks a hash of the bundle after the last E2E rebuild, keeps Saved in the accessibility tree at 440×820, verifies OS and `data-reduced-motion` behavior, and records the canvas 1.5px icon stroke as an intentional Canvas exception to GOAT 2's general 1.75px icon rule.

## Production verification
The integration at 41d32be passed 296 focused tests and the recovery review. Use the same research and exercise the assembled production build.
Check source and bundle with isolated test scratch, verify the bundle hash after E2E, cover the 390px touch status and both reduced-motion signals, and run visual QA at 1440×900 and 440×820. Keep the 1.5px Canvas glyphs requested for this application.
