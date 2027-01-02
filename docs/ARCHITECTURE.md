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
The index is stored before its artboards. During the first save, `unwritten` in it lists the artboards of the sample design that are still
to be stored. If the window of a first visit is gone before they are, the next window takes them from the sample design (`readDocument`)
and stores them at once. When all of them are stored, the index is written once more without `unwritten`, because later it could bring
back an artboard that was deleted. For the same reason no artboard is deleted from the storage while the stored index still lists it
there. An artboard that is missing without being listed there stays away. Older versions ignore that list and drop it with their next
write, together with the artboards they did not find. Should the first window still be at it, both write the same artboards, and the usual
rules for a conflict hold.

`storage/sync.ts` writes with `expectedRev`, where `0` means that the key must not exist yet. All storage work runs one after
another. Its rules:

- On `Error("conflict")` the newer artboard is taken over, and the unsaved edits of the person are put on top if that is certain to
  be right (`storage/join.ts`). It is for text, styles and attributes of layers that still exist, and for new layers. Where an agent
  has set the same field, the person's value stays, because the person wrote last. The step that made the edit now starts from the
  agent's value (`rebaseHistory`), so undo leads back to it. Agents edit under names that begin with `0agent`, so that the notes in
  `edits` tell them from people. If someone has taken the layer to another artboard, its text, styles and attributes follow it there.
- If another person has set the same field, that is in doubt. Undo lives in one window only, so it is no place for the words of
  someone else.
- Everything else is in doubt: an order, a move, a name, a deletion, the place or size of an artboard, and an edit in an instance.
  The name of a text layer that nobody has named follows its text, so it is no edit of its own.
  Then the local artboard is stored under `conflict/<key>/<ts>` first. After that the remote one is taken over, and a notice offers
  to restore the copy. Nothing that a person does in an artboard is lost without a word. It is in
  the document or in a copy, or the window says that it is not saved.
- The page list and comment threads merge. A new order of the artboards stays if only one side has changed it. If two windows change
  the order of the same page, or the same page name or token, at the same moment, one of the two is lost.
- No write asks the host for `keepConflict`, because the host would also keep a copy of what merges. A copy never changes. Its
  key holds the minute and a number that follows from what it shows, so two windows give an equal copy the same key. IDs,
  revisions and edit notes do not count.
- While a person types in a layer, on the canvas or in the inspector, changes of others come in around it. The renderer never
  takes the element out of the page. A change that would take its place away (a deletion, a move to another parent, artboard or
  page, hiding it, making it invisible, detaching its instance) waits until the person has finished (`typingGuard`, `held`). Finished words go into the document like any other edit. If
  the layer is gone by then, they are kept in a copy, and the window says so. A failed write keeps the draft visible for retry.
  If the page goes away while a change waits like that, the version on screen becomes a copy at once (`keepHeld`), with the words
  and with everything else that could not be saved meanwhile.
  On startup, Studio offers saved copies again.
- While a text editor is open, its words are only in the editor (`OpenText`). `typed` in the editor state says that they differ from
  the document, and `saveStatusOf` makes "Unsaved changes" of it, also for a draft that no copy could take yet.
- `Session.onHide` puts the words into the document as an edit of its own and leaves the editor open, because the person can come back
  to it. Words that others stand in the way of stay in the editor, and go into a copy only when it is closed or the page goes away.
  A copy never makes them count as stored, because someone can discard it. It listens to `beforeunload` as well. A save that begins there mostly arrives, and one that begins at `pagehide` does not.
- GOAT does not ask the page for unsaved work. It notices typing by itself and takes it for stored once a later write succeeds.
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
- If a deleted layer is stored in two artboards, its older version is saved away first, before the page list and the artboard that
  had the newer one. Otherwise other windows would show the older version for a moment and could store it as their own.
- Saves are coalesced and stay below the host's budget of 240 writes a minute for all windows. Deletes come first, because they
  make room. Every window hears of every write, and agents stop at 200 of them. In their own window,
  which allows itself 110, they stop after about 80. So a person's save still finds room.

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

Several agents and people edit one document, each in a window of their own. In the open app a tool that changes something is
stored record by record (`DocSync.transact`, `src/storage/agentWrite.ts`, `src/app/agentHost.ts`).

1. The person's unsaved edits are saved first, if the storage takes them. The tool then works on a draft of the newest stored
   document. Nobody sees the draft.
2. If the draft touches more than one record, all of them are read once more before the first write. So two agents who want the
   same artboards meet before anything is stored.
3. Each record is one write with the revision it is based on. It is stored as a whole or not at all. What is stored stays, whatever
   becomes of the rest. Nothing is taken back automatically. Only a new artboard is written once more if someone else has taken its
   place on the page meanwhile, and only as long as nobody has worked in it.
4. If someone else was faster, the newer version is loaded and the same operations run again, up to 20 times, with the same IDs for
   new layers. If a part is stored already and would be something else now, the call stops there and says so.
5. The window takes over what is stored like a change from another window. It becomes one undo step that leads back from exactly
   those records. The step is there as soon as they are on screen. An artboard that comes later goes into the same step. If the person
   has gone on editing, the operations run once more on what they see, so their unsaved edits stay.

The caller hears after 10 seconds at the latest, because GOAT gives an app tool 15. After the answer the call writes nothing more.
The calls of one window run one after another. They do not hold up the person's saves, except in an artboard that the call is just
writing. There the save waits until the call has ended, for at most 10 seconds.
On a host without revisions nothing would stop the two from overlapping. There the person's save waits for the call.

| Outcome of an artboard | Meaning |
|---|---|
| `stored` | It is in the shared storage and stays |
| `conflict` | Someone else has changed it, and nothing of this change is in it. Or it was deleted or changed while the change relied on it |
| `unknown` | It was sent, and the storage has not confirmed it. Read the artboard once more. If the change is there, it was saved. A tool that reads waits up to 4 seconds for the storage then. If it still cannot tell, its answer has a `warning` |
| `refused` | The storage does not take it. It is full, the writes of this minute are used up, or the artboard is too large |
| `not_tried` | It was never sent. The agent can send exactly these operations again, with the IDs from the answer |

| Answer | Meaning |
|---|---|
| result | Every artboard is stored. `artboards` and `rev` name them. A `warning` names an artboard of the change into which someone else has just put a link, an instance or a design token that needs something the change has deleted |
| `conflict` | Nothing was applied. `currentRev` names the present revisions, `null` for an artboard that is gone |
| `split_needed` | Nothing was applied. The artboards need each other, and the answer says how to split the change |
| `not_saved` | Nothing was applied. `reason` says why the storage did not take it |
| `partly_saved` | Some artboards are stored. `artboards` holds the outcome of each, `pageList` that of the page list, and `designTokens` that of the token list. `partly_stored` there means that the new names are saved and the old ones are still there as well |
| `unconfirmed` | At least one outcome is `unknown`. `artboards` holds the others. Read before sending it again |

A conflict is more than a stale `expectedRev`. Operations that fitted what the window showed when the call came, but not
the newest document, are one. So are operations without `expectedRev` that would replace or delete something someone else
has changed since then. Unsaved edits of the person count, and so does text that they are still typing in this window. No tool
takes the layer away in which they type.
Typing in another window is not known here. If an agent stores a new text for the same layer meanwhile, that is applied, and
the person's words replace it when they finish. The agent sees the newer revision at its next call.

**The order of the writes.** Two keys cannot be written at once, and a window can vanish after each write. So
`src/storage/order.ts` puts the records in an order in which the stored document is valid after each of them. What others refer
to comes first, for example a master before its instances and a new artboard before the links to it. Deletions come last, and the
page list after them. For some changes there is no such order. They are refused with `split_needed` before anything is written.

| Change | How to split it |
|---|---|
| Layers that change places between two artboards | One direction with each call |
| New artboards that link to each other | Insert the artboards, then set the links |
| Deleting artboards that link to each other | One artboard with each call |
| New components with instances of each other | Create the components, then insert the instances |
| A component that gains and loses layers, also by `replace`, with an instance in another artboard | Add the layers, then take the others out |

Everything within one artboard works in one call, and so do several new artboards that do not need each other.

**Design tokens and pages.** `patch_tokens` and `patch_pages` are stored in the same way. The token list and the page list are one record,
`canvas/index`. A change that gives a token another name writes it twice: first with the new name next to the old one, then the artboards,
and without the old name at the end. So no stored artboard uses a name that is not in the list. If the call stops in between, the
answer names the old tokens, and `delete` with `replaceWith` finishes the work. If two agents set the same token or page name to different values,
or if someone has just begun to use a token that the change removes, the answer is `conflict`. `expectedTokenHash` stands for the whole token list. A page is
removed after its artboards, and not if someone else has just put an artboard there. `expectedRev` stands for artboards only, so names of pages
and tokens are compared with what the agent could have read even then. An agent cannot use a token that is on the screen and not stored, because a
person has just made it or someone has removed it. A token is not removed while an artboard that uses it cannot be read. Whoever removes a token looks for its uses after that,
and whoever uses one looks for it after that. So at least one of two agents hears of the other, in a conflict or in a `warning`. If the storage does
not answer that last look, or has no list that can be read, a `warning` says that it is not known. What counts is the name in the layer. A layer
that names an alias follows it, so it is no conflict if someone gives the alias another target at the same moment.

**Images.** An image of 32 KB or more is stored next to the artboard, in pieces under `canvas/asset/`. `FrameAssets`
(`src/storage/frameAssets.ts`) takes artboards apart before they are written and puts them together after they are read. The rest of
the storage code sees whole artboards only. All pieces are stored before the artboard that refers to them, and each one counts against
the writes of the minute. If those run out, the pieces that are there stay, and the next try goes on from there. Once an agent has its
answer, no further piece is sent. An artboard of which a piece is missing or damaged counts as unreadable, so that nobody saves it without the image.

A layer that moves to another artboard is stored there first. Until the old artboard is stored as well, both hold it. It is shown
once, in the new artboard, where its count of moves is higher. If the window vanishes in between, it stays like that, and the next
save of the old artboard takes the layer out. A layer that only goes along with the group around it gives way to someone who has moved
it on purpose at the same moment.

**IDs.** Two agents can choose the same ID at the same moment, each for a layer in another artboard. The document would take them
for one layer. So an ID that an agent chooses gets a random ending, and the chosen part stays readable in front. `ids` in the answer
leads from the chosen IDs to the real ones. Later operations of the same call can use the chosen ID, also in `find`, `nodeIds` and
`<use-layer>`: `patch.ts` turns it into the real one wherever an operation names a layer. IDs of layers that exist do not
change, and the stdio server keeps every chosen ID, because nobody else writes to its file.

**Names.** A call that runs again on a newer document looks its names up again. If `find` leads to another layer by then, the answer is
`conflict`, because nobody has meant that one. With `all` it means whatever fits by then, and `found` in the answer names it.

An older version of Canvas in another window writes with revisions as well, so neither overwrites the other. But its own agent
still hears "applied" before anything is stored. Open windows have to be loaded again after an update.

`tests/mcp/records.random.test.ts` lets three agents and a person change the same few artboards at the same moment, with refused and
lost writes, and now and then a window vanishes. After each round the storage is compared with the answers, artboard by artboard
(`RECORD_SEEDS`). `tests/mcp/lists.random.test.ts` does the same for design tokens, pages and large images (`LIST_SEEDS`). `tests/mcp/agents.random.test.ts` lets three agents and two people work on a storage with late, lost and refused
answers (`AGENT_SEEDS`).

## What the tools cost an agent

Everything a tool takes and answers stays in the conversation of the agent. So the cheap way has to be the one that an agent
takes without knowing better.

- **Answers have a budget.** A read that names no size stays below 4,000 characters or 7,000 UTF-8 bytes (`src/mcp/budget.ts`). Exports of code, and of tokens as CSS, are whole. A list that is not whole never stands under its usual name: `frames` and `selection` become `lines`, and `pages` becomes `pageLines`, with `truncated` and a `hint`.
  If the whole answer fits, it is the whole answer. If not, a shorter form comes with `truncated`, `hint` and, for lists,
  `nextCursor`. Calls that name a size (`format`, `depth`, `limit`, `fields`, `maxChars`, `full`) get what they ask for. A list
  that is not whole does not stand under the name of the whole one, so that a script fails instead of missing some.
- **Depth is folded, the end is never cut off.** `src/core/outline.ts` opens whole levels while they fit. A closed layer says how
  many are inside, so nothing is missing without a word.
- **Names are resolved inside the batch.** `src/core/patch.ts` turns `find`, `as`, `update`, `replace` and `arrange` into plain
  operations while the batch runs, and sends each through the same loop. So one wrong operation still refuses the whole batch, edits inside instances become
  overrides, and a batch that runs again on a newer document looks its layers up again.
- **A name never picks by chance.** It means the layers as they were before the batch. Several matches are an error, also if one
  of them is new or already gone. A part of a name does not count. `all` stays on one page unless the page is named, and `nth`
  needs `expectedRev`, because somebody can put a row on top of a list.
- **`<use-layer>` never reaches storage.** It becomes ordinary layers or an instance before the batch is settled. Documents hold
  nothing that an older version does not know. Only `patch_layers` resolves it. In `import_html`, and in code that a person pastes,
  it is an unknown element like any other, so that HTML from elsewhere cannot copy layers out of a document. One batch copies at
  most 20,000 layers this way.
- **`replace` continues what was there.** A layer inside keeps its ID if it reads the same, or if tag, name and place stay. Layers with a link,
  a state or a comment are never matched by guessing: `brief` writes their ID down. What is lost anyway is named in `notes`. A
  component never disappears by the way: the call is refused.
- **Parts are components.** A part is found by the name of a master. There is no second list of names to keep in step.
- **Pictures have a key** (`src/core/picture.ts`) made from the exported markup, not from `rev`: a new name raises `rev` and looks
  the same, and a changed token looks different and does not raise it. The app and the file server draw from one plan.

`goat-app.json` repeats the tool definitions. `node scripts/sync-manifest.ts` writes them. Any change of a definition makes GOAT ask
the owner to allow agents again, so changes are best collected in one release.

## Bundle

`vite build` writes one self-contained `dist/index.html`. A GOAT app frame allows inline script only, so a separate script file
would not load there. For the same reason the app requests nothing from the network.
