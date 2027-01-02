import { COPY, FIX } from "./before.ts";
import { details, main, NEW_BELL, NEW_SCREEN, root } from "./fixture.ts";
import type { Flow, Tools } from "./meter.ts";

/**
 * The five tasks on screens whose layers have no names of their own, by an agent that knows nothing about them. It looks first, and
 * may only use IDs of lines it has read.
 */
interface Line { readonly id: string; readonly tag: string; readonly level: number; readonly rest: string }
const PAGE = "page-1";

async function look(tools: Tools, args: Record<string, unknown>): Promise<Line[]> {
  const answer = (await tools.call("read_layers", args)) as { outline?: string; layer?: Layer };
  if (answer.outline === undefined) return flat(answer.layer!, 0);
  return answer.outline.split("\n").filter((line) => !line.startsWith(".")).map((line) => {
    const [, space, id, tag, rest] = /^( *)(\S+) (\w+)(.*)$/.exec(line)!;
    return { id: id!, tag: tag!, level: space!.length, rest: rest! };
  });
}
interface Layer { id: string; tag: string; name: string; text?: string; children?: Layer[] }
const flat = (layer: Layer, level: number): Line[] => [{ id: layer.id, tag: layer.tag, level, rest: ` ${layer.name} '${layer.text ?? ""}'` }, ...(layer.children ?? []).flatMap((child) => flat(child, level + 1))];
/** The line with these words, or the first one below `after` with this tag. */
const line = (lines: readonly Line[], words: string, tag?: string) => lines.find((item) => item.rest.includes(words) && (!tag || item.tag === tag))!;
const inside = (lines: readonly Line[], parent: Line) => {
  const start = lines.indexOf(parent) + 1;
  const end = lines.findIndex((item, i) => i >= start && item.level <= parent.level);
  return lines.slice(start, end < 0 ? undefined : end);
};
const patch = async (tools: Tools, ops: readonly unknown[], more: Record<string, unknown> = {}) => (await tools.call("patch_layers", { ops, ...more })) as { created: string[]; found?: { id: string }[] };
const boards = (lines: readonly Line[]) => lines.filter((item) => item.level === 0);

export const looking: Readonly<Record<string, Flow>> = {
  async "change one word"(tools) {
    const { found } = await patch(tools, [{ op: "update_text", find: { text: "That was quick", in: "Inbox, solved" }, old: "quick", text: "fast" }]);
    await tools.call("screenshot", { id: found![0]!.id, pad: 40 });
  },
  async "copy a screen, change three places"(tools) {
    const [board] = boards(await look(tools, { id: PAGE }));
    const lines = await look(tools, { id: board!.id });
    const thread = lines.filter((item) => item.tag === "article");
    const head = inside(lines, line(lines, "", "header"));
    const { created } = await patch(tools, [
      { op: "duplicate", nodeId: board!.id, as: "b", name: COPY.name, styles: { left: COPY.left, top: COPY.top } },
      { op: "update_text", nodeId: `@b/${line(head, "", "h1").id}`, text: COPY.title },
      { op: "update", nodeId: `@b/${line(head, "Open").id}`, text: COPY.state, styles: { color: COPY.color } },
      { op: "delete", nodeId: `@b/${thread[3]!.id}` },
    ]);
    await tools.call("screenshot", { id: created[0]!, maxWidth: 720 });
  },
  async "one icon on six screens"(tools) {
    const lines = await look(tools, { id: PAGE });
    const rail = inside(lines, lines[0]!).find((item) => item.tag === "nav")!;
    const icons = (await look(tools, { id: rail.id })).filter((item) => item.tag === "svg");
    // Without names only a picture tells which drawing is the bell.
    await tools.call("screenshot", { id: rail.id });
    await patch(tools, [{ op: "replace", find: { like: icons[5]!.id }, all: true, node: { html: NEW_BELL } }]);
    await tools.call("screenshot", { id: PAGE });
  },
  async "build a new screen"(tools) {
    const [board] = boards(await look(tools, { id: PAGE }));
    const lines = await look(tools, { id: board!.id });
    const [nav, sidebar, center, side] = ["nav", "aside", "main", "aside"].map((tag, i) => inside(lines, lines[0]!).filter((item) => item.level === 1 && item.tag === tag)[i === 3 ? 1 : 0]!);
    const middle = await look(tools, { id: center!.id });
    const [buttons, facts] = [inside(middle, line(middle, "", "header")).filter((item) => item.tag === "button"), await look(tools, { id: side!.id })];
    const rail = await look(tools, { id: nav!.id });
    const use = (id: string, sets: readonly string[] = []) => (sets.length > 0 ? `<use-layer id="${id}">${sets.join("")}</use-layer>` : `<use-layer id="${id}"/>`);
    const set = (id: string, text: string) => `<set id="${id}">${text}</set>`;
    const words = inside(middle, line(middle, "", "article")).filter((item) => item.tag === "span" || item.tag === "p");
    const composer = middle.filter((item) => item.level === 1).at(-1)!;
    const [onDuty, open, late] = NEW_SCREEN.facts;
    const rows = facts.filter((item) => item.tag === "div");
    const fact = (row: Line, label: string, value: string) => use(row.id, inside(facts, row).filter((item) => item.tag === "span").map((item, i) => set(item.id, i === 0 ? label : value)));
    const html = main({ ...NEW_SCREEN, messages: [] }).replace(/<button.*?<\/button>/g, () => use(buttons.shift()!.id))
      .replace("</section>", `${NEW_SCREEN.messages.map((parts) => use(line(middle, "", "article").id, parts.map((text, i) => set(words[i]!.id, text)))).join("")}</section>`);
    const railButtons = rail.filter((item) => item.tag === "button");
    const railHtml = `<use-layer id="${nav!.id}"><set id="${railButtons[0]!.id}" style="color:#5c636b;background-color:#ffffff"/><set id="${railButtons[1]!.id}" style="color:#0b6b45;background-color:#e6f2ec"/></use-layer>`;
    const last = details({ ...NEW_SCREEN, facts: [late!] }).replace("</h2>", `</h2>${fact(rows[0]!, onDuty![1], onDuty![2])}${fact(rows[3]!, open![1], open![2])}`);
    const { created } = await patch(tools, [{ op: "insert", parentId: PAGE, node: { html: root(NEW_SCREEN, `${railHtml}${use(sidebar!.id)}${html}${use(composer.id)}</main>${last}`) } }]);
    await tools.call("screenshot", { id: created[0]!, maxWidth: 720 });
    await patch(tools, [{ op: "update_text", find: { text: NEW_SCREEN.title, in: NEW_SCREEN.name }, text: FIX.title }, { op: "update_style", find: { text: NEW_SCREEN.state, in: NEW_SCREEN.name }, styles: { color: FIX.color } }]);
    await tools.call("screenshot", { id: created[0]!, region: { x: 364, y: 0, width: 796, height: 64 } });
  },
  async "look over the page"(tools) {
    await look(tools, { id: PAGE });
    await tools.call("screenshot", { id: PAGE });
  },
};
