import { expect, it } from "vitest";
import type { LayerNode, LayerPatchOp } from "../../src/core/types.ts";
import { OpenText } from "../../src/interaction/openText.ts";
import { Editor, saveStatusOf } from "../../src/state/editor.ts";
import { sampleDoc } from "../helpers.ts";

const SEEDS = Number(process.env.TYPING_SEEDS ?? 300);
const FIRST = Number(process.env.TYPING_FIRST ?? 1);
/** So few that an agent often writes what the person has typed, or what was there before. */
const WORDS = ["Hello", "One", "Two", ""];

/** The same numbers again for the same seed. */
function generator(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 48271) % 2147483647;
    return state % limit;
  };
}

it.each(Array.from({ length: SEEDS }, (_, i) => FIRST + i))("a person's words and an agent's text survive each other, whenever the page is hidden (seed %i)", async (seed) => {
  const random = generator(seed * 7919);
  const pick = () => WORDS[random(WORDS.length)]!;
  const editor = new Editor(sampleDoc());
  // The name follows the text in two of three runs, and in one of these the layer lies in an instance of a component.
  const kind = seed % 3;
  if (kind > 0) editor.patch([{ op: "rename", nodeId: "title", name: "Hello" }], "Agent", "agent");
  if (kind === 2) editor.patch([{ op: "insert", parentId: "hero", node: { id: "card", tag: "div", children: [{ id: "label", tag: "h1", name: "Hello", text: "Hello" }] } }, { op: "create_component", nodeId: "card" }, { op: "instantiate_component", nodeId: "card", parentId: "side" }], "Agent", "agent");
  const title = kind === 2 ? Object.values(editor.state.doc.nodes).find(({ sourceId }) => sourceId === "label")!.id : "title";
  const opened = editor.state.doc.nodes[title]!;
  /** In half of the stories the texts come from an agent that signs as one. A person's words replace them. In the others someone else has written them, and the words give way. */
  const isSigned = Math.floor(seed / 3) % 2 === 1;
  const sign = (target: Editor, run: () => void) => {
    const { author } = target.state.doc;
    if (isSigned) target.adopt({ ...target.state.doc, author: "0agentaaaaaa" }, []);
    run();
    target.adopt({ ...target.state.doc, author }, []);
  };
  /** A new layer has no note of who has written it, so words go into a copy. */
  let isReplaced = false;
  editor.load(editor.state.doc);
  // The same story where hiding the page does nothing, as if the words had waited in the text editor.
  const waiting = new Editor(sampleDoc());
  waiting.load(editor.state.doc);
  /** An agent has written the text that the layer shows already, because it was stored. Nobody can tell that, so the stories part until the next text. */
  let isBlind = false;
  /**
   * The same for the name, which a new layer takes from its text. Besides, a name follows an agent's text only while it is the same as the
   * text before, and words that were stored can change that. Only the names part then, never the texts.
   */
  let hasOtherName = false;
  /** An agent has written what the layer would show if nothing had been stored. That leaves a mark in an instance which a write without effect does not. */
  const marks = new Set<string>();
  const copies = new Set<string>();
  let isBroken = false;
  editor.sync = { resume: () => {}, saveDraft: async (doc: { nodes: Record<string, { text: string }> }, id: string) => {
    if (isBroken) throw new Error("storage_timeout");
    copies.add(doc.nodes[id]!.text);
  } } as never;
  const log: string[] = [];
  const problems: string[] = [];
  const textNow = () => editor.state.doc.nodes[title]?.text;
  let words = "Hello";
  const open = new OpenText(editor, title, () => words);
  /** What an agent has written after the person's words were last stored. */
  let agents: string | null = null;
  const look = () => JSON.stringify([textNow(), editor.state.doc.nodes[title]?.edits?.text]);
  /** A new layer of another kind can have the same text. Words go into it as they do on main, but what was stored before is not in it. */
  let kindOfMine = opened.tag;
  const isNobodys = () => words === "Hello" && (agents !== null || (isSigned && hasAgentWritten) || editor.state.doc.nodes[title]?.tag !== kindOfMine);
  /** The text and its mark when the editor was opened or the words were last stored. */
  let mine = look();
  /** A new layer that looks exactly like the one from then cannot be told from it. On main it is the same. */
  const note = (text: string) => void (agents = look() === mine ? null : text);
  let hasAgentWritten = false;
  let color = "";
  /** The last name that an agent has given. */
  let agentsName: readonly [string] | null = null;
  const check = (when: string) => {
    if (agents !== null && textNow() !== agents) problems.push(`${when}: "${textNow()}" instead of the agent's "${agents}"`);
    // The words from the beginning are nobody's work once someone else has written others.
    const isKept = words === textNow() || copies.has(words) || isNobodys();
    if (saveStatusOf(editor.state).state === "saved" && !isKept) problems.push(`${when}: "${words}" is called saved`);
  };
  const store = (when: string, run: () => void) => {
    const before = textNow();
    const mark = editor.state.doc.nodes[title]?.edits?.text;
    run();
    if (editor.state.doc.nodes[title]?.edits?.text !== mark || textNow() !== before) {
      if (agents !== null && !isSigned) problems.push(`${when}: wrote over the agent's "${agents}"`);
      agents = null;
      mine = look();
      kindOfMine = editor.state.doc.nodes[title]!.tag;
    }
  };
  for (let i = 0; i < 10; i += 1) {
    const choice = random(10);
    const patch = (...ops: LayerPatchOp[]) => {
      const [shown, other] = [editor, waiting].map(({ state }) => state.doc.nodes[title]!) as [LayerNode, LayerNode];
      for (const op of ops) {
        const text = op.op === "update_text" ? op.text : op.op === "insert" && "text" in op.node ? op.node.text : undefined;
        const follows = (node: LayerNode) => text !== undefined && text.trim() !== "" && node.name === node.text;
        if (text !== undefined && text === other.text && text !== shown.text) {
          marks.add("text");
          if (follows(shown)) marks.add("name");
        }
        if (text !== undefined) isBlind = text === shown.text && (isBlind || text !== other.text);
        // The name that comes with such a text cannot be told either.
        if (op.op === "update_text" && isBlind) hasOtherName = true;
        const name = op.op === "rename" ? op.name : op.op === "insert" ? text || undefined : undefined;
        if (name !== undefined && name === other.name && name !== shown.name) marks.add("name");
        if (name !== undefined) hasOtherName = name === shown.name && (hasOtherName || name !== other.name);
        if (op.op === "update_text" && follows(shown) !== follows(other)) hasOtherName = true;
      }
      for (const target of [editor, waiting]) sign(target, () => void target.patch(ops, "Agent", "agent"));
    };
    if (choice < 3) {
      words = pick();
      log.push(`type "${words}"`);
      editor.noteTyping();
    } else if (choice < 5) {
      log.push("hide");
      store("hide", () => open.store(random(2) === 0));
    } else if (choice === 5) {
      const text = pick();
      const mark = editor.state.doc.nodes[title]!.edits?.text;
      patch({ op: "update_text", nodeId: title, text });
      // The same again changes nothing, so nobody can tell that it was written.
      if (editor.state.doc.nodes[title]!.edits?.text !== mark) {
        note(text);
        hasAgentWritten = true;
      }
      log.push(`agent writes "${text}"`);
    } else if (choice === 6 && kind < 2) {
      const text = pick();
      patch({ op: "delete", nodeId: title }, { op: "insert", parentId: "hero", node: { id: title, tag: random(2) === 0 ? "h1" : "p", text, styles: color ? { color } : {} } });
      note(text);
      hasAgentWritten = true;
      isReplaced = true;
      log.push(`agent replaces the layer with "${text}"`);
    } else if (choice === 9) {
      copies.clear();
      log.push("someone discards the copies");
    } else if (choice === 7) {
      const name = pick() || "Named";
      const mark = editor.state.doc.nodes[title]!.edits?.name;
      patch({ op: "rename", nodeId: title, name });
      if (editor.state.doc.nodes[title]!.edits?.name !== mark) agentsName = [name];
      log.push(`agent names it "${name}"`);
    } else {
      color = `#00000${i}`;
      patch({ op: "update_style", nodeId: title, styles: { color } });
      log.push("agent sets a colour");
    }
    isBroken = random(6) === 0;
    await Promise.resolve();
    await Promise.resolve();
    check(`after "${log.at(-1)}"`);
  }
  isBroken = false;
  const keep = random(2) === 0;
  log.push(keep ? "close" : "Escape");
  if (keep) store("close", () => open.close(true));
  else open.close(false);
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  if (agents !== null && textNow() !== agents) problems.push(`at the end: "${textNow()}" instead of the agent's "${agents}"`);
  if (keep) {
    check("at the end");
    if (words !== textNow() && !copies.has(words) && !isNobodys()) problems.push(`"${words}" is lost after closing`);
    if (isSigned && !isReplaced && words !== textNow() && !isNobodys()) problems.push(`"${words}" gave way to an agent`);
  }
  if (saveStatusOf(editor.state).state !== "saved") problems.push("something is called unsaved after closing");
  if (!keep && !hasAgentWritten && textNow() !== "Hello") problems.push(`Escape leaves "${textNow()}"`);
  const last = editor.state.doc.nodes[title]!;
  if (!keep && !hasAgentWritten) {
    if (last.name !== (agentsName?.[0] ?? opened.name)) problems.push(`Escape leaves the name "${last.name}"`);
    if (!agentsName && last.overrides?.some((field) => !field.startsWith("styles."))) problems.push("Escape leaves an override");
  }
  if (!keep && !isBlind) {
    const view = ({ state }: Editor) => {
      const { text, name, overrides } = state.doc.nodes[title]!;
      if (hasOtherName) marks.add("name");
      return JSON.stringify([text, hasOtherName ? "?" : name, (overrides ?? []).filter((field) => !marks.has(field))]);
    };
    if (view(editor) !== view(waiting)) problems.push(`Escape leaves ${view(editor)}, and not ${view(waiting)}`);
  }
  if (kind === 2 && !keep && !hasAgentWritten) {
    editor.patch([{ op: "update_text", nodeId: "label", text: "From the component" }], "Agent", "agent");
    if (textNow() !== "From the component") problems.push("the instance does not follow its component after Escape");
  }
  if (color && editor.state.doc.nodes[title]!.styles.color !== color) problems.push("the agent's colour is gone");
  expect(problems, log.join("\n")).toEqual([]);
});
