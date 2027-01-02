import { COPY, FIX, WORD } from "./before.ts";
import { details, main, NEW_BELL, NEW_SCREEN, root } from "./fixture.ts";
import type { Flow, Tools } from "./meter.ts";

/** The same five tasks with the tools of this folder, as `read_guide("short-edits")` teaches them. */
const patch = async (tools: Tools, ops: readonly unknown[]) => (await tools.call("patch_layers", { ops })) as { created: string[]; found: { ids: string[] }[] };
/** What an agent does not know it has to read. The page ID comes from the first look at the document. */
const PAGE = "page-1";
const use = (name: string) => `<use-layer name="${name}" in="Inbox"/>`;

/** The new screen in the words of an agent: shared parts by name with their new words, and only what is new as HTML. */
function newScreen(): string {
  const words = (pairs: readonly (readonly [string, string])[]) => pairs.map(([name, text]) => `<set name="${name}">${text}</set>`).join("");
  const part = (name: string, nth: number, pairs: readonly (readonly [string, string])[]) => `<use-layer name="${name}" in="Inbox" nth="${nth}">${words(pairs)}</use-layer>`;
  const [onDuty, open, late] = NEW_SCREEN.facts;
  const html = main({ ...NEW_SCREEN, messages: [] })
    .replace(/<button aria-label="Button (\w+)".*?<\/button>/g, (_all, name: string) => use(`Button ${name}`))
    .replace("</section>", `${NEW_SCREEN.messages.map(([who, when, body]) => part("Message", 1, [["Author", who], ["When", when], ["Body", body]])).join("")}</section>`);
  const facts = details({ ...NEW_SCREEN, facts: [late!] }).replace("</h2>", `</h2>${part("Fact", 1, [["Customer", onDuty![1]], ["Fact value", onDuty![2]]])}${part("Fact", 4, [["Answer time", open![1]], ["Fact value", open![2]]])}`);
  const rail = '<use-layer name="Rail" in="Inbox"><set name="Rail inbox" style="color:#5c636b;background-color:#ffffff"/><set name="Rail people" style="color:#0b6b45;background-color:#e6f2ec"/></use-layer>';
  return root(NEW_SCREEN, `${rail}${use("Sidebar")}${html}${use("Composer")}</main>${facts}`);
}

export const after: Readonly<Record<string, Flow>> = {
  async "change one word"(tools) {
    const { found } = await patch(tools, [{ op: "update_text", find: { text: "That was quick", in: "Inbox, solved" }, text: WORD.new }]);
    await tools.call("screenshot", { id: found[0]!.ids[0]!, pad: 40 });
  },
  async "copy a screen, change three places"(tools) {
    const { created } = await patch(tools, [
      { op: "duplicate", find: "Inbox", as: "b", name: COPY.name, styles: { left: COPY.left, top: COPY.top } },
      { op: "update_text", find: { name: "Title", in: "@b" }, text: COPY.title },
      { op: "update", find: { name: "State", in: "@b" }, text: COPY.state, styles: { color: COPY.color } },
      { op: "delete", find: { name: "Message", in: "@b", nth: 4 } },
    ]);
    await tools.call("screenshot", { id: created[0]!, maxWidth: 720 });
  },
  async "one icon on six screens"(tools) {
    await patch(tools, [{ op: "replace", find: "Icon bell", all: true, node: { html: NEW_BELL } }]);
    await tools.call("screenshot", { id: PAGE });
  },
  async "build a new screen"(tools) {
    await tools.call("read_layers", { id: PAGE });
    const { created } = await patch(tools, [{ op: "insert", parentId: PAGE, node: { html: newScreen() } }]);
    await tools.call("screenshot", { id: created[0]!, maxWidth: 720 });
    await patch(tools, [
      { op: "update_text", find: { name: "Title", in: NEW_SCREEN.name }, text: FIX.title }, { op: "update_style", find: { name: "State", in: NEW_SCREEN.name }, styles: { color: FIX.color } },
    ]);
    await tools.call("screenshot", { id: created[0]!, region: { x: 364, y: 0, width: 796, height: 64 } });
  },
  async "look over the page"(tools) {
    await tools.call("read_layers", { id: PAGE });
    await tools.call("screenshot", { id: PAGE });
  },
};
