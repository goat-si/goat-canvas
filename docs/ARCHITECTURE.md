# Architecture

GOAT Canvas is a design canvas whose document is HTML and CSS. The same bundle runs alone in a browser tab and inside a
GOAT app frame.

```text
core  <-  storage, renderer, mcp  <-  state  <-  interaction  <-  components, panels  <-  App
          mcp-server uses core + mcp only (no DOM)
```

`src/core` has no DOM and no React, so the browser app, the unit tests and the stdio MCP server run the same code.

## Document

```text
CanvasDoc
  pages     ordered list of { id, name, frameIds }
  frames    id -> { id, pageId, x, y, width, height, rev }
  nodes     id -> { id, tag, name, parentId, children, styles, attrs, text?, hidden?, locked?, moves?, edits?, component?, instanceOf?, sourceId?, overrides?, linkToArtboardId?, transition? }
  comments  id -> { id, pageId, frameId?, nodeId?, u, v, x, y, resolved, messages }
```

An artboard is a frame record and a root layer that **share one ID**. Artboard operations use that ID.

| Op on an artboard ID | Effect |
|---|---|
| `insert` with `parentId` = page ID | new artboard; `left`, `top`, `width`, `height` in `styles` set its place and size |
| `update_style` | `left`, `top`, `width`, `height` change the artboard; every other property styles its root layer |
| `move` with `parentId` = page ID | reorder, or send to another page |
| `duplicate`, `delete`, `rename`, `toggle` | as for a layer |

Rules of the patch engine (`core/patch.ts`):

- A batch is atomic. The first invalid op throws `PatchError` with its index, and the document stays the same object.
- Disallowed content never fails a batch. It is removed and named in `dropped`.
- `insert` accepts an unused `id`, so a later op in the same batch can refer to the new layer.
- `index` in `move` counts the target's children after the layer has left its old place.
- A layer holds either text or child layers. Mixed content becomes `span` layers.
- Each batch raises `rev` of every artboard it touched. `patch_layers` compares it with `expectedRev`: a number when the batch
  touches one artboard, or a map from artboard ID to number.

### Linked components and navigation

See the [v1 field and operation contract](M0-CONTRACTS.md#wave-2-additions). Instances store ordinary
layers with their own IDs. `core/components.ts` reconciles them by source ID before patch settlement,
so incremental rendering, search, comments and selection use the same tree. A master change can
affect several frame revisions, but each rises at most once per batch. The MCP engine prepares
the batch once, verifies the affected revisions and passes that exact result to the editor or file
host. The file lock covers refresh through commit. Storage still uses independent per-key CAS.

Readers join the available frame records before resolving component links. A missing master leaves
the last saved instance visible. Later composition can resolve it without making a watcher write.
A local master deletion explicitly detaches its instances. Duplication and recovery remap internal
references, and recovery verifies the remapped metadata before dismissing the saved copy.

Frame records can arrive out of order. An unmatched source layer or an existing text override that
cannot hold the master's new children leaves that instance intact. Other artboards remain editable.
Only an explicit change to a previously present source removes its counterpart. When fresh loading
projects a newer master onto an older instance, the source revision contributes to the destination's
public revision. Even numbers in the upper half of the safe integer range identify those temporary
projections. Authored revisions skip those numbers. Clients must echo the revision they read.
The stored key's CAS token stays separate. Relinking during undo preserves edits
made while detached as overrides.

`core/reactComponents.ts` groups linked occurrences by master, generating props only where values
differ. HTML uses the concrete tree. Present uses a separate inert frame renderer with keyboard
buttons over visible links. The artboard and buttons share the same fit transform. Preview state is
local to the modal and never moves the editor camera or selection.

## Undo that respects other writers

A history entry holds the records that one step changed, before and after. Undo is a three-way merge per record and per
field. A field someone else changed since keeps their value, so undo never removes an agent's edit. `parentId` is authoritative and `children` lists are repaired after a merge.

Studio stores token kinds in the names of ordinary v1 string values. The prefixes are `color-`,
`spacing-`, `radius-` and `font-`. Existing unprefixed tokens remain usable. A rename rewrites
references using the token resolver's grammar, including aliases and SVG paint. It settles changed
layers together to advance frame revisions without creating new instance overrides. History checks
both names before replaying a rename and refuses to remove a token needed by a newer binding.
The Code panel's document-wide `@theme` format is local UI state. It leaves the MCP formats unchanged.

## Untrusted content

Agents, pasted HTML and stored records are all untrusted. `core/html.ts` tokenises text into a plain tree without a DOM.
`core/sanitizer.ts` checks tags, attributes and style values against allowlists. The renderer builds elements with
`createElement`, `setAttribute`, `style.setProperty` and `textContent`. No path uses `innerHTML`.

SVG IDs and their references are prefixed per artboard when a tree is rendered or exported.

The offline prototype follows a stricter resource policy than ordinary HTML. `core/prototypeExport.ts`
walks visible layers in page order, checks tags, attributes and styles, resolves tokens and permits
only scoped SVG references and embedded raster resources. Link destinations become page-local indexes.
The file stores artwork in a JSON block with less-than signs escaped at the HTML boundary.
`core/prototypePlayer.ts` creates inert artwork and positions separate buttons over its links.
The content security policy permits the fixed player and stylesheet by nonce.
Opacity is resolved before deciding which artboards and links can be shared. Unrecognized opacity math
is treated as transparent. A transparent child can still affect layout. Its export retains a blank
box with layout properties and measured dimensions when available, omitting content and links.

## Storage

One key per record, so two people on two artboards never collide:

| Key | Value |
|---|---|
| `canvas/index` | page names, artboard order, pending deletions and optional design tokens |
| `canvas/frame/<id>` | one artboard with its layers |
| `lock/agents`, `lock/agents/<id>/<n>` | only while an agent's change of several keys is written |
| `canvas/comment/<id>` | one comment thread |
| `conflict/<key>/<ts>` | an artboard version set aside during conflict resolution |
| `conflict-restore/<key>/<ts>` | original v1 frame, with a destination line added on successful recovery |

Studio uses the same checked HTML and Tailwind tree for import preview and insertion. Token references stay in layer styles.
The renderer, PNG and SVG exports resolve them from the document. Browser storage and the stdio file host share the v1
index. Concurrent changes to separate tokens merge by name. An index over 1,000 tokens stays unsaved with an error.

Renaming a token is one local history entry, but the index and artboards have separate storage keys. The first index
write publishes the new name and retains definitions still used by the stored artboards. Each artboard can then move
to the new name. A final index write drops the old name when the last reference has moved. An interrupted save can
leave both names in the document. If the intermediate index would exceed the storage limits, dependent artboards
wait. If another writer edits a name being removed or creates the same name with a different value, undo the local
change to accept the stored definition before trying again.

The artboard record carries its `pageId`. If the index and the artboards disagree, the artboards win.
Deleted artboards are listed in the index until their keys are gone, so an interrupted delete never brings one back.

`storage/sync.ts` writes with `expectedRev`, where `0` means that the key must not exist yet. All storage work runs one after
another. Its rules:

- On `Error("conflict")` the newer artboard is taken over, and the unsaved edits of the person are put on top if that is certain to
  be right (`storage/join.ts`). It is for text, styles and attributes of layers that still exist, and for new layers. Where both
  sides have set the same field, the person's value stays, because the person wrote last. The step that made the edit now starts
  from the other value (`rebaseHistory`), so undo leads back to it. The rule is the same whether an agent or another person has
  stored it. If someone has taken the layer to another artboard, its text, styles and attributes follow it there.
- Everything else is in doubt: an order, a move, a name, a deletion, the place or size of an artboard, and an edit in an instance.
  Then the local artboard is stored under `conflict/<key>/<ts>` first. After that the remote one is taken over, and a notice offers
  to restore the copy. Nothing that a person does is lost without a word: it is in the document, in a copy, or one undo away.
- The page list and comment threads merge. A new order of the artboards stays if only one side has changed it. If two windows change
  the order of the same page, or the same page name or token, at the same moment, one of the two is lost.
- No write asks the host for `keepConflict`, because the host would also keep a copy of what merges. A copy never changes. Its
  key holds the minute and a number that follows from what it shows, so two windows give an equal copy the same key. IDs,
  revisions and edit notes do not count.
- While a person types in a layer, on the canvas or in the inspector, changes of others come in around it. The renderer never
  takes the element out of the page. A change that would take its place away (a deletion, a move to another parent, artboard or
  page, hiding it, detaching its instance) waits until the person has finished (`typingGuard`, `held`). Finished words go into the document like any other edit. If
  the layer is gone by then, they are kept in a copy, and the window says so. A failed write keeps the draft visible for retry.
  On startup, Studio offers saved copies again.
- Restoring records `restoredFrom` on the new artboard. A retry reuses a matching restored tree. Only after the stored
  tree and placement are checked does Studio dismiss the original at its expected revision. The restore journal remains
  readable if Undo interrupts cleanup, even when writes are rate-limited. An acknowledgment adds the destination
  ID, page ID, x, y, width and height as a space-separated line before the original payload. Studio hides the entry while the
  saved placement and content match. It keeps the current and 19 most recent matching recoveries. Pending or
  unmatched entries remain available for explicit recovery or dismissal.
- A write whose answer was lost is remembered. If its value turns up in the storage, it is ours and not a conflict.
- Merging never makes anything unsaved, only an edit on this client does. What the document shows follows from the stored
  records alone (`composeFrames`), whatever the order in which they arrive. A client that only watches writes nothing.
  Only an artboard that receives a layer from one with local edits has to be stored as well.
- A layer's place and its content are two questions. Each field notes in `edits` how often it was edited and up to which
  edit each author is included (`core/versions.ts`). Where two stored versions meet, each field comes from the one that edited it more often, so
  text typed into a group survives when someone else moves the group.
- Two versions of a layer can be stored in two artboards at the same moment. If that overtakes an edit, an order or a move of a
  person without knowledge of it, their window keeps a copy of its version.
- A save without an answer can have arrived. Before anything else is compared, the window looks up what has become of it.
- A layer that changes its parent counts it in `moves`. Two keys cannot be written at once, so the new artboard is stored
  first. While both hold the layer, it is shown where the number is higher. If the new artboard cannot be stored, the old one
  keeps the layer on board and is not deleted either.
- What the storage refuses is set aside with its reason, and tried again when a record it depends on changes. This also holds
  for a conflict whose local version is too large for a copy. Everything else goes on being saved.
- The page list names an artboard that is being deleted with its revision. If an edit brings the artboard back, its newer
  revision protects it.
- A notice about a change stays queued until its revision was read, also while unsaved edits stand in the way.
- Saves are coalesced and stay below the host's budget of 240 writes a minute for all windows. Deletes come first, because they
  make room.

`tests/storage/sync.random.test.ts` plays three people and a watcher with late and lost answers, with and without a
size limit, against these rules. `SYNC_SEEDS=2000 pnpm exec vitest run tests/storage/sync.random.test.ts` looks wider.
`tests/storage/loss.random.test.ts` lets three people edit few layers in every way, often two at the same moment, and checks that
nothing they do is lost without a word (`tests/facts.ts`). `LOSS_SEEDS` sets how many runs it makes.

| Environment | Adapter |
|---|---|
| `window.goat.storage` exists | GOAT bridge. Missing v2 methods are detected one by one |
| Browser tab | IndexedDB with the same `rev` rules, `BroadcastChannel` between tabs |
| Neither works | Memory, and the status line says that nothing is saved |

## Movement at 60 frames a second

A pointer gesture writes to DOM elements inside one `requestAnimationFrame` and never to React state. On release it
commits one patch batch, which is one undo step. The camera, selection outlines, handles and pins are positioned the same way.

The flex grips share the resize gesture lifecycle, including cancellation. Dragging a free layer
uses `translate3d` ahead of its existing transforms. A move measures snap targets once and reuses
their anchors. The overlay reads selection, pulse and comment positions before writing them.

## Agents

One engine (`src/mcp/engine.ts`) serves four doors: `window.goat.tools.handle`, `window.__GOAT_APP_MCP__`, JSON-RPC over
`postMessage`, and the stdio server in `mcp-server/`.

Several agents and people edit one document, each in a window of their own. In the open app a tool that changes something
runs as a transaction (`DocSync.transact`, `src/app/agentHost.ts`):

1. The news and the person's unsaved edits are dealt with first. The tool then works on a draft of the newest document.
   Nobody sees the draft.
2. Its keys are written with `expectedRev`: new content, then deletions, then the page list. If someone else was faster, the
   newer version is loaded and the same operations run again. After 8 such losses the call is a conflict.
3. Then everything is looked at once more (`findNewer`). What the tool only relied on must not have changed. What it has written in
   several artboards must still be there as a whole. And no other artboard may have got something that the change did not know of: one
   of its layers, a link to what it has deleted, or a newer master of an instance that it has written.
4. Only then the draft becomes the document, as one undo step, and the caller hears that it was applied. If the person has gone on
   editing, the operations run once more on what they see. So their unsaved edits stay what they are.

| Answer | Meaning |
|---|---|
| result | Everything is in the shared storage |
| `conflict` | Nothing was applied. `currentRev` names the present revisions, `null` for an artboard that is gone |
| `not_saved` | Nothing was applied. The storage is busy, full or does not answer |
| `unconfirmed` | The change was sent, and 10 seconds have passed or the answer was lost. It may still arrive. Read before sending it again |
| `partly_saved` | The change touched several artboards, and someone built on the first before the last was stored. `saved` names them |

A conflict is more than a stale `expectedRev`. Operations that fitted what the window showed when the call came, but not
the newest document, are one. So are operations without `expectedRev` that would replace or delete something someone else
has changed since then. Unsaved edits of the person count, and so does text that they are still typing in this window. No tool
takes the layer away in which they type.
Typing in another window is not known here. If an agent stores a new text for the same layer meanwhile, that is applied, and
the person's words replace it when they finish. The agent sees the newer revision at its next call.

Two keys cannot be written at once. So a change of several keys takes a turn first (`storage/turn.ts`): the key `lock/agents`,
created with `expectedRev: 0` and deleted afterwards. Other agents wait for that, because what they see meanwhile may be taken
back. A change of one key only looks whether the turn is free. People never wait, and an agent that waits does not hold up the
person's saves in its window.

- The record of the turn names every key that the change can write, and its undo step. A step that is too long for one record is
  stored in several before it, as `lock/agents/<id>/<n>`.
- The change counts from the moment in which that record is deleted. Only then the caller hears that it was applied.
- Every window watches the record, also one without an agent. If it does not change for 5 seconds, the holder has vanished, and the
  window takes the turn over (`DocSync.repair`). If all of the change is there, it stays. If only a part is there, that part is
  undone, and everything that people have done in between stays (`storage/repair.ts`). Each artboard names the last turn in which an
  agent has written it (`turn`), so nothing is undone that the holder never wrote.
- A holder that was only slow can wake up later. Before each write it makes sure that it still has the turn, and renews it after 2
  seconds. Whoever takes over gives each named key a new revision first, so a write that is still on its way does not fit any more.
  A key that does not exist has no revision. If the late write makes a new artboard, the window that sent it removes it again.
- No time is stored, and no clock is compared with another one. Who waits measures how long the record has stayed the same.

The turn only keeps agents from building on half a change. The revisions still protect every key, because people write at any
time. An older version of Canvas in another window does not know the turn. It can change an artboard in between like a person, and
it can build on half a change. Its own agent still hears "applied" before anything is stored.

If a second artboard has changed after the first was stored, the operations run again on the newer version, with the same IDs for new layers. What is stored already is only written again if they come to something
else. If they do not fit any more, the first artboard is written back, unless someone has linked to it, commented on it or used its
new component by then. A layer that has moved into it stays there, but with its
old count of moves. Another window may have let go of it in its old artboard by then, and would show it nowhere. To tell that from a
deletion, each artboard names the last 50 layers that were deleted in it (`gone`).

`tests/mcp/agents.random.test.ts` lets three agents and two people work on a storage with late, lost and refused answers, and
checks that every answer was true. `AGENT_SEEDS=2000` looks wider. `tests/mcp/order.random.test.ts` lets three agents and a person
change the same few layers at the same moment. The document must be what comes out when the applied calls run one after another in
some order (`ORDER_SEEDS`).

## Bundle

`vite build` writes one self-contained `dist/index.html`. A GOAT app frame allows inline script only, so a separate script file
would not load there. For the same reason the app requests nothing from the network.
