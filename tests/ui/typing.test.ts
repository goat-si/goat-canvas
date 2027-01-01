import { describe, expect, it } from "vitest";
import type { LayerPatchOp } from "../../src/core/types.ts";
import { OpenText } from "../../src/interaction/openText.ts";
import { Editor, saveStatusOf } from "../../src/state/editor.ts";
import { MemoryCells, memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import type { CanvasStorage } from "../../src/storage/types.ts";
import { sampleDoc } from "../helpers.ts";

const text = (value: string): LayerPatchOp => ({ op: "update_text", nodeId: "title", text: value });

function typeInto(shown?: string) {
  const editor = new Editor(sampleDoc());
  const copies: { text: string }[] = [];
  editor.sync = { saveDraft: async (doc: { nodes: Record<string, { text: string }> }, id: string) => void copies.push({ text: doc.nodes[id]!.text }) } as never;
  let words = shown ?? "Hello";
  const open = new OpenText(editor, "title", () => words);
  return {
    editor, open, copies,
    type(next: string) {
      words = next;
      editor.noteTyping();
    },
    agent: (...ops: LayerPatchOp[]) => editor.patch(ops, "Agent", "agent"),
    stored: () => editor.state.doc.nodes.title?.text,
    status: () => saveStatusOf(editor.state).state,
    steps: () => editor.state.history.past.map(({ label }) => label),
  };
}

describe("the status while a text editor is open", () => {
  it("follows each key, and each change of the document by others", () => {
    const { type, agent, open, status } = typeInto();
    expect(status()).toBe("saved");
    type("Words");
    expect(status()).toBe("unsaved");
    agent(text("Agent"));
    expect(status()).toBe("unsaved");
    agent(text("Words"));
    expect(status(), "the document has the same words now").toBe("saved");
    agent({ op: "delete", nodeId: "title" });
    expect(status()).toBe("unsaved");
    type("Hello");
    expect(status(), "there is nothing of the person to lose").toBe("saved");
    type("More");
    open.close(false);
    expect(status()).toBe("saved");
  });

  it("calls words unsaved again if someone writes over them after they were stored, and keeps them in one copy", () => {
    const { type, agent, open, status, stored, copies } = typeInto();
    type("Words");
    open.store(false);
    expect([status(), stored()]).toEqual(["saved", "Words"]);
    agent(text("Agent"));
    expect(status()).toBe("unsaved");
    open.store(false);
    open.close(true);
    expect([stored(), copies.map((copy) => copy.text)]).toEqual(["Agent", ["Words"]]);
  });

  it("does so too if the layer is deleted, but not for words that the person has taken back", () => {
    const one = typeInto();
    one.type("Words");
    one.open.store(false);
    one.agent({ op: "delete", nodeId: "title" });
    expect(one.status()).toBe("unsaved");
    one.open.close(true);
    expect(one.copies.map((copy) => copy.text)).toEqual(["Words"]);
    const other = typeInto();
    other.type("Words");
    other.open.store(false);
    other.type("Hello");
    expect(other.status(), "the document still has the words").toBe("unsaved");
    other.agent(text("Agent"));
    expect(other.status()).toBe("saved");
    other.open.close(true);
    expect([other.stored(), other.copies]).toEqual(["Agent", []]);
  });

  it("says nothing of unsaved words if only an agent has changed the text, or if the editor shows it in another way", () => {
    const one = typeInto();
    one.agent(text("Agent"));
    expect(one.status()).toBe("saved");
    const other = typeInto("Hello ");
    expect(other.status()).toBe("saved");
    other.open.store(true);
    expect(other.stored()).toBe("Hello");
  });

  it("leaves an error of the storage visible", () => {
    const { editor, type } = typeInto();
    type("Words");
    editor.set({ status: { state: "error", detail: "Not saved" } });
    expect(saveStatusOf(editor.state)).toEqual({ state: "error", detail: "Not saved" });
  });
});

describe("a text editor that is open when the page is hidden", () => {
  it("has its words stored once, and goes on from there", () => {
    const { open, type, stored, status, steps, editor } = typeInto();
    open.store(false);
    expect(steps(), "nothing was typed").toEqual([]);
    type("First");
    // A page that is loaded again tells of it up to three times.
    for (const isLeaving of [true, false, true]) open.store(isLeaving);
    expect([stored(), status(), editor.openText]).toEqual(["First", "saved", open]);
    expect(steps()).toEqual(["Edit text"]);
    type("First and second");
    expect(status()).toBe("unsaved");
    open.close(true);
    expect([stored(), status(), editor.openText]).toEqual(["First and second", "saved", null]);
    expect(steps()).toEqual(["Edit text", "Edit text"]);
    for (let i = 0; i < 2; i += 1) editor.undo();
    expect(stored()).toBe("Hello");
  });

  it("gives back the text from before with Escape, but never in place of what an agent has set since", () => {
    const mine = typeInto();
    mine.type("First");
    mine.open.store(false);
    mine.type("Second");
    mine.open.close(false);
    expect([mine.stored(), mine.status()]).toEqual(["Hello", "saved"]);
    const other = typeInto();
    other.type("First");
    other.open.store(false);
    other.agent(text("Agent"));
    other.open.close(false);
    expect([other.stored(), other.copies]).toEqual(["Agent", []]);
  });

  it("does not take back what an agent has written, also if it is the same as the words", () => {
    const { open, type, agent, stored, steps } = typeInto();
    type("Matching");
    agent(text("Matching"));
    open.store(false);
    open.close(false);
    expect([stored(), steps()]).toEqual(["Matching", ["Agent"]]);
  });

  it("keeps the words if an agent has written the same first and something else later", async () => {
    const { open, type, agent, stored, copies, status } = typeInto();
    type("My draft");
    agent(text("My draft"));
    open.store(false);
    expect(status()).toBe("saved");
    agent(text("Agent"));
    expect(status()).toBe("unsaved");
    open.close(true);
    await Promise.resolve();
    expect([stored(), copies.map((copy) => copy.text)]).toEqual(["Agent", ["My draft"]]);
  });

  it.each<[string, LayerPatchOp[][]]>([
    ["over later words", [[text("First")]]],
    ["after another text", [[text("Agent")], [text("First")]]],
    ["in a new layer with the same ID", [[{ op: "delete", nodeId: "title" }, { op: "insert", parentId: "hero", node: { id: "title", tag: "h2", text: "First" } }]]],
  ])("leaves it to an agent that has written the earlier words again, %s", (how, patches) => {
    const { open, type, agent, stored } = typeInto();
    type("First");
    open.store(false);
    if (how === "over later words") {
      type("Second");
      open.store(false);
    }
    for (const ops of patches) agent(...ops);
    open.close(false);
    expect(stored()).toBe("First");
  });

  it("leaves the text of an agent alone if the person types back to the one from before", async () => {
    const { open, type, agent, stored, copies, status } = typeInto();
    type("Draft");
    agent(text("Agent"));
    open.store(false);
    type("Hello");
    for (let i = 0; i < 2; i += 1) open.store(false);
    open.close(true);
    await Promise.resolve();
    expect([stored(), copies.map((copy) => copy.text), status()]).toEqual(["Agent", [], "saved"]);
  });

  it("takes back all its steps with Escape and leaves the work of others in between", () => {
    const { open, type, agent, stored, editor } = typeInto();
    type("First");
    open.store(false);
    agent({ op: "update_style", nodeId: "title", styles: { color: "#111111" } });
    type("Second");
    open.store(false);
    agent({ op: "update_style", nodeId: "a", styles: { color: "#222222" } });
    open.close(false);
    const colours = () => ["title", "a"].map((id) => editor.state.doc.nodes[id]!.styles.color);
    expect([stored(), ...colours()]).toEqual(["Hello", "#111111", "#222222"]);
    editor.undo();
    expect([stored(), ...colours()]).toEqual(["Second", "#111111", "#222222"]);
  });

  it.each<[string, string[], string, string]>([
    // Text and name are the same at first, so the name follows the text.
    ["after the words", ["First"], "Agent", "Agent"],
    ["with a name that the layer had from earlier words", ["First", "Second"], "First", "First"],
  ])("gives back the text with Escape but keeps a name that an agent has given the layer %s", (_, words, name, expected) => {
    const { open, type, agent, stored, editor } = typeInto();
    agent({ op: "rename", nodeId: "title", name: "Hello" });
    for (const item of words) {
      type(item);
      open.store(false);
    }
    agent({ op: "rename", nodeId: "title", name });
    type("Third");
    open.store(false);
    open.close(false);
    expect([stored(), editor.state.doc.nodes.title!.name]).toEqual(["Hello", expected]);
  });

  it("gives back a name that came from the words, also if an agent has deleted the text since", () => {
    const { open, type, agent, stored, editor } = typeInto();
    agent({ op: "rename", nodeId: "title", name: "Hello" });
    type("First");
    open.store(false);
    agent(text(""));
    open.close(false);
    expect([stored(), editor.state.doc.nodes.title!.name]).toEqual(["", "Hello"]);
  });

  it("gives back a name that came from the text, also if the words were deleted in between", () => {
    const { open, type, agent, stored, editor } = typeInto();
    agent({ op: "rename", nodeId: "title", name: "Hello" });
    for (const item of ["First", ""]) {
      type(item);
      open.store(false);
    }
    expect(editor.state.doc.nodes.title!.name).toBe("First");
    open.close(false);
    expect([stored(), editor.state.doc.nodes.title!.name]).toEqual(["Hello", "Hello"]);
  });

  it("leaves no mark in an instance after Escape, so that it goes on following its component", () => {
    const editor = new Editor(sampleDoc());
    editor.patch([{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }], "Agent", "agent");
    const label = Object.values(editor.state.doc.nodes).find(({ sourceId }) => sourceId === "a")!.id;
    let words = "First";
    const open = new OpenText(editor, label, () => words);
    words = "Typed";
    open.store(false);
    expect(editor.state.doc.nodes[label]!.text).toBe("Typed");
    open.close(false);
    expect(editor.state.doc.nodes[label]!.overrides).toBeUndefined();
    editor.patch([{ op: "update_text", nodeId: "a", text: "New" }], "Agent", "agent");
    expect(editor.state.doc.nodes[label]!.text).toBe("New");
  });

  it("does not offer an earlier version of a draft again once a later one is kept", async () => {
    const { open, type, agent, editor } = typeInto();
    const kept: string[] = [];
    let failures = 1;
    editor.sync = { saveDraft: async (doc: { nodes: Record<string, { text: string }> }, id: string) => {
      if (failures-- > 0) throw new Error("storage_timeout");
      kept.push(doc.nodes[id]!.text);
    } } as never;
    type("Draft");
    agent(text("Agent"));
    open.store(true);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(editor.state.drafts.map((draft) => [draft.text, draft.error])).toEqual([["Draft", "storage_timeout"]]);
    type("Draft, finished");
    open.close(true);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect([kept, editor.state.drafts]).toEqual([["Draft, finished"], []]);
  });

  it("does not put words that were stored over the later ones of an agent, and keeps them in a copy", () => {
    const { open, type, agent, stored, copies } = typeInto();
    type("First");
    open.store(false);
    agent(text("Agent"));
    open.close(true);
    expect([stored(), copies.map((copy) => copy.text)]).toEqual(["Agent", ["First"]]);
  });

  it("makes a copy only when the page goes away or the editor is closed, and calls the words unsaved until then", async () => {
    const { open, type, agent, stored, copies, status } = typeInto();
    type("First");
    agent(text("Agent"));
    open.store(false);
    expect([stored(), copies, status()]).toEqual(["Agent", [], "unsaved"]);
    open.store(true);
    await Promise.resolve();
    expect([stored(), copies.map((copy) => copy.text), status()], "the page can stay after all").toEqual(["Agent", ["First"], "unsaved"]);
    type("First and second");
    open.close(true);
    await Promise.resolve();
    expect([copies.map((copy) => copy.text), status()]).toEqual([["First", "First and second"], "saved"]);
  });

  it("forgets a copy that could not be written after Escape, or if the words are in the document after all", async () => {
    for (const end of ["Escape", "typed back", "same words"]) {
      const { open, type, agent, editor, status } = typeInto();
      editor.sync = { saveDraft: () => Promise.reject(new Error("storage_timeout")) } as never;
      type("Draft");
      agent(text("Agent"));
      open.store(true);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(editor.state.drafts).toHaveLength(1);
      if (end === "typed back") type("Hello");
      if (end === "same words") agent(text("Draft"));
      open.close(end !== "Escape");
      expect([editor.state.drafts, status()], end).toEqual([[], "saved"]);
    }
  });

  it("gives back the name from before if the person types back to the first text that an agent has deleted", () => {
    const { open, type, agent, stored, editor } = typeInto();
    agent({ op: "rename", nodeId: "title", name: "Hello" });
    type("Typed");
    open.store(false);
    expect(editor.state.doc.nodes.title!.name).toBe("Typed");
    agent(text(""));
    type("Hello");
    open.close(true);
    expect([stored(), editor.state.doc.nodes.title!.name]).toEqual(["", "Hello"]);
  });

  it("does not write over an agent's text after the person has typed back to the first one and goes on", async () => {
    const { open, type, agent, stored, copies } = typeInto();
    type("Typed");
    open.store(false);
    agent(text("Agent"));
    type("Hello");
    open.store(false);
    type("More");
    open.store(false);
    open.close(true);
    await Promise.resolve();
    expect([stored(), copies.map((copy) => copy.text)]).toEqual(["Agent", ["More"]]);
  });

  it("leaves nothing behind in an instance if the person types back to the first text", () => {
    const editor = new Editor(sampleDoc());
    editor.patch([{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }], "Agent", "agent");
    const label = Object.values(editor.state.doc.nodes).find(({ sourceId }) => sourceId === "a")!.id;
    let words = "First";
    const open = new OpenText(editor, label, () => words);
    words = "Typed";
    open.store(false);
    words = "First";
    open.close(true);
    expect(editor.state.doc.nodes[label]!.overrides).toBeUndefined();
    editor.patch([{ op: "update_text", nodeId: "a", text: "New" }], "Agent", "agent");
    expect(editor.state.doc.nodes[label]!.text).toBe("New");
  });

  it("is not cut at the limit as long as the page stays, and is not called saved after that", () => {
    const { open, type, stored, status } = typeInto();
    type("a".repeat(20_001));
    open.store(false);
    expect([stored(), status()]).toEqual(["Hello", "unsaved"]);
    open.store(true);
    expect([stored()!.length, status()]).toEqual([20_000, "unsaved"]);
  });
});

describe("the copy of words that others stand in the way of", () => {
  async function openWindow(cells: MemoryCells, name: string, change: (storage: CanvasStorage) => CanvasStorage = (storage) => storage) {
    const editor = new Editor(sampleDoc());
    const sync = new DocSync(change(memoryStorage(cells, name)), {
      getDoc: () => editor.state.doc, adopt: (doc, changed) => editor.adopt(doc, changed), onStatus: (status) => editor.set({ status }), onConflict: (notice) => editor.addConflict(notice),
    });
    const { doc, empty } = await sync.load();
    editor.load(empty ? sampleDoc() : doc);
    editor.sync = sync;
    editor.onDocChange = (source) => void (source !== "remote" && sync.noteChange());
    sync.start();
    await sync.flush();
    let words = "Hello";
    const open = new OpenText(editor, "title", () => words);
    /** Types into a text that an agent changes meanwhile. */
    const collide = (next: string) => {
      let typed = editor.state.doc.nodes.a!.text!;
      const other = new OpenText(editor, "a", () => typed);
      typed = next;
      editor.patch([{ op: "update_text", nodeId: "a", text: `Agent before ${next}` }], "Agent", "agent");
      return other;
    };
    return { editor, sync, open, collide, type: (next: string) => void ((words = next), editor.noteTyping()), status: () => saveStatusOf(editor.state).state };
  }
  const copiesIn = (cells: MemoryCells) => [...cells.cells].filter(([key, { value }]) => key.startsWith("conflict/") && value !== null);
  const settle = async (...pages: { sync: DocSync }[]) => {
    for (let i = 0; i < 4; i += 1) for (const { sync } of pages) await sync.flush();
  };

  it("is there again after closing if someone has discarded it while the editor was open", async () => {
    const cells = new MemoryCells();
    const mine = await openWindow(cells, "mine");
    mine.type("My words");
    mine.editor.patch([text("Agent")], "Agent", "agent");
    mine.open.store(true);
    await settle(mine);
    const [[key]] = copiesIn(cells) as [[string, unknown]];
    await memoryStorage(cells, "theirs").delete(key);
    expect(mine.status()).toBe("unsaved");
    mine.open.close(true);
    await settle(mine);
    expect(copiesIn(cells).map(([, { value }]) => value!.includes("My words"))).toEqual([true]);
    expect([mine.status(), mine.editor.state.doc.nodes.title!.text]).toEqual(["saved", "Agent"]);
  });

  it("is sent at once, also if there is one of this artboard already, because a page that goes away cannot wait for an answer", async () => {
    const cells = new MemoryCells();
    const calls: string[] = [];
    const log = <T extends unknown[], R>(name: string, run: (...args: T) => R) => (...args: T) => {
      calls.push(name);
      return run(...args);
    };
    const mine = await openWindow(cells, "mine", (storage) => ({ ...storage, set: log("set", storage.set), keys: log("keys", storage.keys), getWithRev: log("get", storage.getWithRev) }));
    for (const words of ["First draft", "Second draft"]) {
      const open = mine.collide(words);
      await settle(mine);
      calls.length = 0;
      open.close(true);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(calls[0], words).toBe("set");
      await settle(mine);
    }
    expect(copiesIn(cells).map(([, { value }]) => ["First draft", "Second draft"].filter((words) => value!.includes(words)))).toEqual([["First draft"], ["Second draft"]]);
  });

  it("is a new one for other words, so that it is not thrown away as an old one", async () => {
    const cells = new MemoryCells();
    const [mine, other] = [await openWindow(cells, "mine"), await openWindow(cells, "other")];
    mine.type("Words");
    mine.editor.patch([text("Agent")], "Agent", "agent");
    // The page begins to go away and stays after all.
    mine.open.store(true);
    await settle(mine);
    for (let i = 0; i < 19; i += 1) {
      other.collide(`Other ${i}`).close(true);
      await settle(other);
    }
    mine.type("Final words");
    mine.open.close(true);
    await settle(mine);
    other.collide("One more").close(true);
    await settle(other);
    expect(copiesIn(cells)).toHaveLength(20);
    expect(copiesIn(cells).filter(([, { value }]) => value!.includes("Final words"))).toHaveLength(1);
  });

  it("is one copy for the two signs that a page goes away", async () => {
    const cells = new MemoryCells();
    const mine = await openWindow(cells, "mine");
    mine.type("Words");
    mine.editor.patch([text("Agent")], "Agent", "agent");
    for (let i = 0; i < 2; i += 1) mine.open.store(true);
    await settle(mine);
    expect(copiesIn(cells)).toHaveLength(1);
  });

  it.each(["the page began to go away", "that failed", "another window was first"])("is a new one on closing if %s, because the earlier one can be discarded or old", async (before) => {
    const cells = new MemoryCells();
    const written: [string, number | undefined][] = [];
    let isBroken = before === "that failed";
    const mine = await openWindow(cells, "mine", (storage) => ({ ...storage, async set(key, value, options) {
      if (key.startsWith("conflict/")) {
        if (isBroken) throw new Error("storage_timeout");
        written.push([key, options?.expectedRev]);
      }
      return storage.set(key, value, options);
    } }));
    const other = await openWindow(cells, "other");
    mine.type("My words");
    if (before === "another window was first") {
      other.type("Their words");
      other.open.store(false);
      mine.open.store(false);
      await Promise.all([other.sync.flush(), mine.sync.flush()]);
    } else {
      mine.editor.patch([text("Agent")], "Agent", "agent");
      mine.open.store(true);
    }
    await settle(mine, other);
    isBroken = false;
    // The key of a copy is its time.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const earlier = new Set(written.map(([key]) => key));
    written.length = 0;
    mine.open.close(true);
    await settle(mine, other);
    expect(written.map(([key, rev]) => [earlier.has(key), rev])).toEqual([[false, 0]]);
    expect(copiesIn(cells).some(([key, { value }]) => key === written[0]![0] && value!.includes("My words"))).toBe(true);
    expect(mine.editor.state.drafts).toEqual([]);
  });

  it("is there for the one of two windows that stored the same layer a moment later", async () => {
    const cells = new MemoryCells();
    const [one, two] = [await openWindow(cells, "one"), await openWindow(cells, "two")];
    one.type("Words of one");
    two.type("Words of two");
    one.open.store(false);
    two.open.store(false);
    await Promise.all([one.sync.flush(), two.sync.flush()]);
    await settle(one, two);
    one.open.close(true);
    two.open.close(true);
    await settle(one, two);
    const stored = cells.cells.get("canvas/frame/hero")!.value!;
    const lost = ["Words of one", "Words of two"].filter((words) => !stored.includes(words));
    expect(lost).toHaveLength(1);
    expect(copiesIn(cells).length).toBeGreaterThan(0);
    expect(copiesIn(cells).every(([, { value }]) => value!.includes(lost[0]!))).toBe(true);
  });
});
