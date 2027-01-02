// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inspector } from "../../src/panels/Inspector.tsx";
import { AppProvider } from "../../src/state/useEditor.ts";
import { CanvasView } from "../../src/interaction/canvasView.ts";
import { MemoryCells } from "../../src/storage/memory.ts";
import { copiesIn, finish, layersIn, openPage, type Page } from "../page.ts";

/** What others do must not close, hide or overwrite the text editor in which a person is typing. */
describe("an open text editor", () => {
  const ends: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });
  afterEach(() => {
    for (const end of ends.splice(0)) end();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function open(before: (page: Page) => void = () => {}) {
    const cells = new MemoryCells();
    const other = await openPage(cells, "other");
    before(other);
    await finish(other.sync.flush());
    const mine = await openPage(cells, "mine");
    const div = () => document.body.appendChild(document.createElement("div"));
    const view = new CanvasView(mine.editor, div(), div(), div());
    ends.push(() => view.destroy());
    const settle = async (...pages: Page[]) => {
      for (const { sync } of pages) await finish(sync.flush());
      await vi.advanceTimersByTimeAsync(3000);
    };
    return { cells, other, mine, view, settle };
  }

  it("on the canvas stays when its page is deleted while an edit of the page list is not saved yet", async () => {
    const { cells, other, mine, view, settle } = await open(({ editor }) => editor.addPage());
    mine.editor.editTokens({ color: "#123456" }, "Token");
    expect(view.editText("title")).toBe(true);
    const element = view.stage.elementOf("title") as HTMLElement;
    element.innerText = "한";
    other.editor.deletePage("page-1");
    await settle(other);
    expect([mine.editor.state.pageId, view.text.active, element.isConnected, element.innerText]).toEqual(["page-1", true, true, "한"]);
    expect(mine.editor.state.status.state).toBe("unsaved");
    view.text.finish();
    await settle(mine);
    // The artboard is gone, so the words are in a copy. The token is stored.
    expect(copiesIn(cells).map((key) => cells.cells.get(key)!.value!.includes("한"))).toEqual([true]);
    expect(mine.editor.state.doc.tokens).toEqual({ color: "#123456" });
    expect(mine.editor.state.status).toEqual({ state: "saved" });
  });

  it.each([
    ["hidden", { op: "toggle", nodeId: "row", hidden: true }], ["not displayed", { op: "update_style", nodeId: "row", styles: { display: "none" } }],
    ["invisible", { op: "update_style", nodeId: "row", styles: { visibility: "hidden" } }],
  ] as const)("on the canvas stays in sight when its group is %s, and the words are saved there", async (_how, op) => {
    const { cells, other, mine, view, settle } = await open();
    expect(view.editText("a")).toBe(true);
    const element = view.stage.elementOf("a") as HTMLElement;
    element.innerText = "한글";
    other.editor.edit([op], "Hide");
    await settle(other);
    expect([view.text.active, element.closest("[data-goat-hidden]"), getComputedStyle(element.parentElement!).display, element.parentElement!.style.visibility]).toEqual([true, null, "flex", ""]);
    view.text.finish();
    await settle(mine);
    expect(layersIn(cells).get("a").text).toBe("한글");
    for (const { editor } of [mine, other]) expect(editor.state.doc.nodes.row).toMatchObject(op.op === "toggle" ? { hidden: true } : { styles: op.styles });
    expect(copiesIn(cells)).toEqual([]);
  });

  it("in the inspector stays when the instance is detached", async () => {
    const { cells, other, mine, view, settle } = await open(({ editor }) => editor.edit([{ op: "create_component", nodeId: "row" }, { op: "instantiate_component", nodeId: "row", parentId: "side" }], "Component"));
    const { id, parentId } = Object.values(mine.editor.state.doc.nodes).find((node) => node.sourceId === "a")!;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    ends.push(() => act(() => root.unmount()));
    mine.editor.select([id]);
    act(() => root.render(createElement(AppProvider, { value: { editor: mine.editor, view } }, createElement(Inspector))));
    const field = document.querySelector<HTMLTextAreaElement>(".text-content textarea")!;
    act(() => field.focus());
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "한");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      other.editor.edit([{ op: "detach_instance", nodeId: parentId! }], "Detach");
      await settle(other);
    });
    expect([field.isConnected, field.value, mine.editor.state.typingId, mine.editor.state.doc.nodes[id]!.text]).toEqual([true, "한", id, "First"]);
    await act(async () => {
      field.blur();
      await settle(mine);
    });
    // Text of an instance and text of a plain layer are not the same thing. So the words are in the document or in a copy.
    const words = [layersIn(cells, "side").get(id)?.text, ...copiesIn(cells).map((key) => cells.cells.get(key)!.value)];
    expect(words.some((value) => value?.includes("한"))).toBe(true);
    expect(mine.editor.state.status).toEqual({ state: "saved" });
  });
});

