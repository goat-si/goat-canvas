// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { FrameRenderer } from "../../src/renderer/frameRenderer.ts";
import { Editor } from "../../src/state/editor.ts";
import { apply, sampleDoc } from "../helpers.ts";

it("deduplicates transform previews and restores only touched geometry without rebuilding styles", () => {
  const renderer = new FrameRenderer("hero");
  const doc = apply(sampleDoc(), [
    { op: "update_style", nodeId: "title", styles: { transform: "rotate(15deg)", translate: "4px 2px", opacity: 0.8 } },
  ]);
  renderer.render(doc);
  const { style } = renderer.elementOf("title")!;
  const start = renderer.writes;
  const preview = { transform: "translate3d(12px, 8px, 0) rotate(15deg)" };
  renderer.preview("title", preview);
  renderer.preview("title", preview);
  expect(renderer.writes - start).toBe(1);
  expect(style.transform).toBe(preview.transform);
  expect(style.translate).toBe("4px 2px");
  const create = vi.spyOn(document, "createElement");
  renderer.restore("title");
  expect(create).not.toHaveBeenCalled();
  create.mockRestore();
  expect(renderer.writes - start).toBe(2);
  expect(style.transform).toBe("rotate(15deg)");
  expect(style.opacity).toBe("0.8");

  renderer.preview("title", preview);
  renderer.render(apply(doc, [{ op: "update_style", nodeId: "title", styles: { transform: "scale(2)" } }]));
  renderer.preview("title", preview);
  renderer.restore("title");
  expect(style.transform).toBe("scale(2)");
});

it("replays the same preview across a token-only update and restores the latest tokens", () => {
  const doc = apply(sampleDoc(), [
    { op: "update_style", nodeId: "title", styles: { width: "$size", opacity: "$fade", "border-radius": "$round" } },
  ]);
  const renderer = new FrameRenderer("hero");
  renderer.render({ ...doc, tokens: { size: "100px", fade: "0.8", round: "4px" } });
  const { style } = renderer.elementOf("title")!;
  const resize = { width: "72px", opacity: "0.55" };
  renderer.preview("title", resize);
  renderer.restore("title");
  expect([style.width, style.opacity]).toEqual(["100px", "0.8"]);
  const preview = { ...resize, "border-radius": "2px" };
  renderer.preview("title", preview);
  renderer.render({ ...doc, tokens: { size: "120px", round: "8px" } });
  expect([style.width, style.opacity, style.borderRadius]).toEqual(["120px", "", "8px"]);
  renderer.preview("title", preview);
  expect([style.width, style.opacity, style.borderRadius]).toEqual(["72px", "0.55", "2px"]);
  renderer.restore("title");
  expect([style.width, style.opacity, style.borderRadius]).toEqual(["120px", "", "8px"]);
});

it("writes only changed drag properties across 512 layers and leaves siblings and history alone", () => {
  const children = Array.from({ length: 512 }, (_, i) => ({
    id: `item-${i}`, text: String(i), styles: { width: 80, height: 24, color: "red", opacity: 0.8 },
  }));
  const editor = new Editor(apply(sampleDoc(), [{ op: "insert", parentId: "hero", node: { id: "group", children } }]));
  const { doc, history } = editor.state;
  const renderer = new FrameRenderer("hero");
  renderer.render(doc);
  const sibling = renderer.elementOf("title")!;
  const observer = new MutationObserver(() => {});
  observer.observe(renderer.shadow, { subtree: true, childList: true, attributes: true, characterData: true });
  const drag = (x: number) => {
    for (const { id } of children) renderer.preview(id, { translate: `${x}px 0px`, opacity: "0.55" });
  };
  const writes = renderer.writes;
  drag(10);
  expect(observer.takeRecords()).toHaveLength(1024);
  drag(10);
  renderer.render(doc);
  expect(observer.takeRecords()).toHaveLength(0);
  expect(renderer.writes - writes).toBe(1024);
  drag(12);
  expect(observer.takeRecords()).toHaveLength(512);
  expect(renderer.elementOf("item-511")!.style.translate).toBe("12px 0px");
  for (const { id } of children) renderer.restore(id);
  expect(observer.takeRecords()).toHaveLength(1024);
  expect(renderer.writes - writes).toBe(2560);
  for (const { id } of children) {
    const { style } = renderer.elementOf(id)!;
    expect(style.translate).toBe("");
    expect(style.opacity).toBe("0.8");
    renderer.restore(id);
  }
  expect(observer.takeRecords()).toHaveLength(0);
  observer.disconnect();
  expect(renderer.elementOf("title")).toBe(sibling);
  expect(editor.state.doc).toBe(doc);
  expect(editor.state.history).toBe(history);
  expect(doc.nodes["item-0"]!.styles.opacity).toBe("0.8");
});

it("restores direct gesture writes without clearing the style attribute or rewriting unrelated properties", () => {
  const renderer = new FrameRenderer("hero");
  renderer.render(sampleDoc());
  const title = renderer.elementOf("title")!;
  title.style.translate = "2px 4px";
  title.style.opacity = "0.55";
  renderer.preview("title", { width: "120px" });
  const remove = vi.spyOn(title, "removeAttribute");
  const set = vi.spyOn(title.style, "setProperty");
  renderer.restore("title");
  expect(title.style.translate).toBe("");
  expect(title.style.opacity).toBe("");
  expect(title.style.width).toBe("");
  expect(title.style.fontSize).toBe("40px");
  expect(remove).not.toHaveBeenCalledWith("style");
  expect(set).not.toHaveBeenCalled();
});

it("restores overlapping shorthands, removed properties, scoped references and multiline text", () => {
  const renderer = new FrameRenderer("hero");
  const doc = apply(sampleDoc(), [
    { op: "update_style", nodeId: "title", styles: { flex: "1 1 auto", "flex-grow": 2, "padding-left": 6, fill: "url(#paint)", cursor: "pointer" } },
    { op: "update_text", nodeId: "title", text: "Two\nlines" },
  ]);
  renderer.render(doc);
  const { style } = renderer.elementOf("title")!;
  const patch = { flex: "0 0 auto", "flex-grow": null, padding: "10px", fill: null, "white-space": null };
  renderer.preview("title", patch);
  expect(style.flexGrow).toBe("");
  expect(style.paddingTop).toBe("10px");
  expect(style.getPropertyValue("fill")).toBe("");
  const set = vi.spyOn(style, "setProperty");
  const remove = vi.spyOn(style, "removeProperty");
  renderer.preview("title", patch);
  expect(set).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  renderer.restore("title");
  expect(style.flexGrow).toBe("2");
  expect(style.flexShrink).toBe("1");
  expect(style.flexBasis).toBe("auto");
  expect(style.paddingLeft).toBe("6px");
  expect(style.paddingTop).toBe("");
  expect(style.getPropertyValue("fill")).toBe("url(#hero-paint)");
  expect(style.whiteSpace).toBe("pre-line");
  expect(style.cursor).toBe("");
});

it("keeps partial previews until restore and discards them when a layer is replaced", () => {
  const renderer = new FrameRenderer("hero");
  const doc = apply(sampleDoc(), [{ op: "update_style", nodeId: "title", styles: { right: 12 } }]);
  renderer.render(doc);
  const title = renderer.elementOf("title")!;
  const resize = { width: "50px", right: null };
  renderer.preview("title", resize);
  renderer.preview("title", { height: "24px" });
  expect(title.style.width).toBe("50px");
  expect(title.style.right).toBe("");
  renderer.restore("title");
  expect(title.style.right).toBe("12px");
  expect(title.style.width).toBe("");
  expect(title.style.height).toBe("");

  renderer.preview("title", resize);
  renderer.render(apply(doc, [{ op: "delete", nodeId: "title" }]));
  renderer.restore("title");
  renderer.render(doc);
  renderer.preview("title", resize);
  const replacement = renderer.elementOf("title")!;
  expect(replacement).not.toBe(title);
  expect(replacement.style.width).toBe("50px");
  expect(replacement.style.right).toBe("");
});

it("uses the latest document during a preview and keeps the live editing element intact", () => {
  const renderer = new FrameRenderer("hero");
  const doc = sampleDoc();
  renderer.render(doc);
  const title = renderer.elementOf("title")!;
  renderer.editing = "title";
  title.textContent = "In progress";
  const patch = { width: "125px", "font-size": null };
  renderer.preview("title", patch);
  renderer.render(apply(doc, [{ op: "update_style", nodeId: "title", styles: { width: 150, color: "red" } }]));
  renderer.preview("title", patch);
  expect(title.style.width).toBe("125px");
  renderer.restore("title");
  expect(title.style.width).toBe("150px");
  expect(title.style.fontSize).toBe("40px");
  expect(title.style.color).toBe("red");
  expect(renderer.elementOf("title")).toBe(title);
  expect(title.textContent).toBe("In progress");
});
