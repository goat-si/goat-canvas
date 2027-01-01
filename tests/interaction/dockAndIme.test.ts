// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ErrorBoundary } from "../../src/components/ErrorBoundary.tsx";
import type { CanvasView } from "../../src/interaction/canvasView.ts";
import { pasteInto } from "../../src/interaction/clipboard.ts";
import { shortcutKey } from "../../src/interaction/ime.ts";
import { listenToKeyboard } from "../../src/interaction/keyboard.ts";
import { TextEditor } from "../../src/interaction/textEdit.ts";
import { CameraController } from "../../src/renderer/cameraController.ts";
import { FrameRenderer, SHADOW_CSS } from "../../src/renderer/frameRenderer.ts";
import { Stage } from "../../src/renderer/stage.ts";
import { Editor, SHEET } from "../../src/state/editor.ts";
import { memoryStorage } from "../../src/storage/memory.ts";
import { DocSync } from "../../src/storage/sync.ts";
import { sampleDoc } from "../helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = "";
  document.documentElement.lang = "";
});

describe("physical-key Hangul shortcuts & IME guard", () => {
  const stubView = (editor: Editor) => ({
    editor,
    text: { active: false },
    fitPage: vi.fn(),
    fitSelection: vi.fn(),
    zoomTo100: vi.fn(),
    zoomBy: vi.fn(),
    zoomTo: vi.fn(),
  }) as unknown as CanvasView;

  it("maps Hangul physical keys (e.g. ㄹ / KeyF) to tool shortcuts when not composing", () => {
    const editor = new Editor(sampleDoc());
    const stop = listenToKeyboard(stubView(editor));
    try {
      const pairs: readonly (readonly [string, string, string])[] = [
        ["ㄹ", "KeyF", "frame"],
        ["ㄱ", "KeyR", "box"],
        ["ㅅ", "KeyT", "text"],
        ["ㅊ", "KeyC", "comment"],
        ["ㅗ", "KeyH", "hand"],
        ["ㅍ", "KeyV", "select"],
      ];
      for (const [key, code, tool] of pairs) {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }));
        expect(editor.state.tool).toBe(tool);
      }
    } finally {
      stop();
    }
  });

  it("blocks physical-key shortcuts during composition or keyCode 229 and inside inputs", () => {
    const editor = new Editor(sampleDoc());
    const stop = listenToKeyboard(stubView(editor));
    try {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ㄹ", code: "KeyF", isComposing: true, bubbles: true, cancelable: true }));
      expect(editor.state.tool).toBe("select");

      const legacy = new KeyboardEvent("keydown", { key: "ㄹ", code: "KeyF", bubbles: true, cancelable: true });
      Object.defineProperty(legacy, "keyCode", { value: 229 });
      document.body.dispatchEvent(legacy);
      expect(editor.state.tool).toBe("select");

      const input = document.createElement("input");
      document.body.append(input);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ㄹ", code: "KeyF", bubbles: true, cancelable: true }));
      expect(editor.state.tool).toBe("select");
    } finally {
      stop();
    }
  });

  it("preserves non-QWERTY Latin layouts while falling back to event.code for non-Latin keys, and supports plain +/- zoom", () => {
    expect(shortcutKey(new KeyboardEvent("keydown", { key: "z", code: "KeyY" }))).toBe("z");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: ";", code: "KeyZ" }))).toBe(";");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: "[", code: "Minus" }))).toBe("[");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: ")", code: "Minus" }))).toBe(")");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: "è", code: "KeyT" }))).toBe("è");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: "à", code: "KeyZ" }))).toBe("à");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: "ㅋ", code: "KeyZ" }))).toBe("z");
    expect(shortcutKey(new KeyboardEvent("keydown", { key: "ㄹ", code: "KeyF" }))).toBe("f");

    const editor = new Editor(sampleDoc());
    const view = stubView(editor);
    const stop = listenToKeyboard(view);
    try {
      // Dvorak Latin "u" on physical KeyF must NOT trigger the Frame ("f") tool.
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyF", bubbles: true, cancelable: true }));
      expect(editor.state.tool).toBe("select");

      // Plain + / = and - zoom on canvas.
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "+", code: "Equal", shiftKey: true, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "-", code: "Minus", bubbles: true, cancelable: true }));
      expect(view.zoomBy).toHaveBeenNthCalledWith(1, 1.25);
      expect(view.zoomBy).toHaveBeenNthCalledWith(2, 0.8);
    } finally {
      stop();
    }
  });
});

describe("document rename persistence & undo", () => {
  it("sanitizes, persists through DocSync without a save loop, and supports undo/redo", async () => {
    const editor = new Editor(sampleDoc());
    const storage = memoryStorage();
    const sync = new DocSync(storage, {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed) => editor.adopt(doc, changed),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    await sync.load();
    editor.sync = sync;
    editor.onDocChange = (source) => { if (source !== "remote") sync.noteChange(); };
    sync.start();
    await sync.flush();

    editor.renameDoc("  Design   System \t ");
    expect(editor.state.doc.name).toBe("Design System");
    await sync.flush();
    expect(editor.state.status.state).toBe("saved");

    const stored = await storage.getWithRev("canvas/index");
    expect(JSON.parse(stored!.value).name).toBe("Design System");

    editor.undo();
    expect(editor.state.doc.name).toBe("Untitled");
    editor.redo();
    expect(editor.state.doc.name).toBe("Design System");
    sync.stop();
  });
});

describe("3-stage bottom sheet FSM", () => {
  it("uses 720px SHEET breakpoint, opens panels at half, and collapses to peek only at <=720px", () => {
    expect(SHEET).toBe(720);
    vi.stubGlobal("innerWidth", 540);
    const editor = new Editor(sampleDoc());
    expect(editor.state.sheetStage).toBe("half");

    editor.togglePanel("left");
    expect(editor.state.leftOpen).toBe(true);
    expect(editor.state.sheetStage).toBe("half");

    editor.collapseSheetToPeek();
    expect(editor.state.sheetStage).toBe("peek");

    editor.setSheetStage("expanded");
    expect(editor.state.sheetStage).toBe("expanded");

    // Reopening a panel resets the sheet to half.
    editor.togglePanel("right");
    expect(editor.state.rightOpen).toBe(true);
    expect(editor.state.leftOpen).toBe(false);
    expect(editor.state.sheetStage).toBe("half");

    // Above SHEET (e.g. 768px side drawer), collapseSheetToPeek is a no-op.
    vi.stubGlobal("innerWidth", 768);
    editor.collapseSheetToPeek();
    expect(editor.state.sheetStage).toBe("half");
  });
});

describe("TextEditor auto-zoom, camera restore & IME blur guard", () => {
  function setupTextView(zoom: number, fontSizePx: number) {
    document.documentElement.dataset.reducedMotion = "true";
    const base = sampleDoc();
    const doc = { ...base, nodes: { ...base.nodes, title: { ...base.nodes.title!, styles: { ...base.nodes.title!.styles, "font-size": `${fontSizePx}px` } } } };
    const editor = new Editor(doc);
    const viewport = document.createElement("div");
    Object.defineProperty(viewport, "clientWidth", { value: 600, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 500, configurable: true });
    const world = document.createElement("div");
    viewport.append(world);
    document.body.append(viewport);

    const stage = new Stage(world);
    stage.render(doc, editor.state.pageId);
    const camera = new CameraController(world);
    camera.set({ x: 20, y: 30, z: zoom });
    camera.drawn = camera.camera;
    const viewStub = {
      editor,
      viewport,
      stage,
      camera,
      overlay: {
        invalidate: vi.fn(),
        rectOf: () => ({ x: 100, y: 80, width: 120, height: 24 }),
      },
      stageInsets: () => ({ top: 28, right: 16, bottom: 62, left: 16 }),
    } as unknown as CanvasView;
    const text = new TextEditor(viewStub);
    return { editor, stage, camera, text };
  }

  it("auto-zooms to >=14px when fontSize*zoom < 11px and restores camera on finish unless user moved it", () => {
    const { camera, text } = setupTextView(0.4, 16); // 16 * 0.4 = 6.4px < 11px
    const before = { ...camera.camera };
    expect(text.start("title")).toBe(true);
    expect(camera.camera.z * 16).toBeGreaterThanOrEqual(14 - 1e-6);

    text.finish(true);
    expect(camera.camera).toEqual(before);

    // If user manually pans during edit, finish preserves the user's camera.
    expect(text.start("title")).toBe(true);
    expect(camera.camera.z * 16).toBeGreaterThanOrEqual(14 - 1e-6);
    camera.pan(40, -20);
    const afterPan = { ...camera.camera };
    text.finish(true);
    expect(camera.camera).toEqual(afterPan);
  });

  it("does not prematurely close on blur while IME composition is active", async () => {
    vi.useFakeTimers();
    const { stage, text } = setupTextView(1, 16);
    expect(text.start("title")).toBe(true);
    const element = stage.rendererFor("title")!.elementOf("title") as HTMLElement;

    element.dispatchEvent(new Event("compositionstart"));
    element.blur();
    // Still active immediately after blur while composing.
    expect(text.active).toBe(true);

    // Completing composition flushes the deferred finish cleanly.
    element.dispatchEvent(new Event("compositionend"));
    await Promise.resolve();
    expect(text.active).toBe(false);
  });
});

describe("ShadowRoot Korean word-break inheritance", () => {
  it("declares .artboard:lang(ko) baseline inheritance without overriding explicit layer styles", () => {
    expect(SHADOW_CSS).toContain(".artboard:lang(ko)");
    expect(SHADOW_CSS).toContain("word-break:keep-all");

    const base = sampleDoc();
    const doc = { ...base, nodes: { ...base.nodes, title: { ...base.nodes.title!, styles: { ...base.nodes.title!.styles, "word-break": "break-all" } } } };
    const renderer = new FrameRenderer("hero");
    document.documentElement.lang = "ko";
    document.body.append(renderer.host);
    renderer.render(doc);

    const titleEl = renderer.elementOf("title") as HTMLElement;
    expect(titleEl.style.wordBreak).toBe("break-all");
  });
});

describe("HTML paste via importHtml, image file paste & flush-first ErrorBoundary", () => {
  it("routes Cmd+V HTML paste through importHtml with Tailwind utility conversion", () => {
    const editor = new Editor(sampleDoc());
    editor.select(["hero"]);
    const html = '<div class="p-4 rounded-lg" style="color: #165abc">Tailwind paste</div>';
    const data = {
      types: ["text/plain"],
      files: [] as unknown as FileList,
      getData: (type: string) => (type === "text/plain" ? html : ""),
    } as unknown as DataTransfer;

    expect(pasteInto(editor, data)).toBe(true);
    const createdId = editor.state.selection[0]!;
    const created = editor.state.doc.nodes[createdId]!;
    expect(created.text).toBe("Tailwind paste");
    expect(created.styles["padding-top"]).toBe("16px");
    expect(created.styles["border-radius"]).toBe("8px");
    expect(created.styles.color).toBe("#165abc");
  });

  it("pastes raster image files from clipboardData.files as img layers", async () => {
    const editor = new Editor(sampleDoc());
    editor.select(["hero"]);
    const pngBytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const file = new File([pngBytes], "hero-shot.png", { type: "image/png" });
    const data = {
      types: ["Files"],
      files: [file] as unknown as FileList,
      getData: () => "",
    } as unknown as DataTransfer;

    expect(pasteInto(editor, data)).toBe(true);
    await vi.waitFor(() => {
      const node = editor.state.doc.nodes[editor.state.selection[0] ?? ""];
      expect(node?.tag).toBe("img");
      expect(node?.name).toBe("hero-shot");
      expect(node?.attrs.src).toMatch(/^data:image\/png;base64,/);
    });
  });

  it("pastes browser-copied images as files when clipboard HTML contains only an external img, while keeping rich HTML tables ahead of companion preview files", async () => {
    const pngBytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const file = new File([pngBytes], "copied.png", { type: "image/png" });

    // Case 1: browser "Copy image" puts both external <img src="https://..."> HTML and the image File.
    const editorImg = new Editor(sampleDoc());
    editorImg.select(["hero"]);
    const imgClipboard = {
      types: ["text/html", "Files"],
      files: [file] as unknown as FileList,
      getData: (type: string) => (type === "text/html" ? '<html><body><!--StartFragment--><img src="https://example.com/photo.png" alt="Photo"><!--EndFragment--></body></html>' : ""),
    } as unknown as DataTransfer;
    expect(pasteInto(editorImg, imgClipboard)).toBe(true);
    await vi.waitFor(() => {
      const node = editorImg.state.doc.nodes[editorImg.state.selection[0] ?? ""];
      expect(node?.tag).toBe("img");
      expect(node?.attrs.src).toMatch(/^data:image\/png;base64,/);
    });

    // Case 2: spreadsheet/rich copy puts HTML table plus a companion preview PNG file.
    const editorRich = new Editor(sampleDoc());
    editorRich.select(["hero"]);
    const richClipboard = {
      types: ["text/html", "Files"],
      files: [file] as unknown as FileList,
      getData: (type: string) => (type === "text/html" ? "<table><tr><td>Quarterly revenue</td></tr></table>" : ""),
    } as unknown as DataTransfer;
    expect(pasteInto(editorRich, richClipboard)).toBe(true);
    const tableNode = editorRich.state.doc.nodes[editorRich.state.selection[0] ?? ""];
    expect(tableNode?.tag).toBe("table");
  });

  it("flushes open text and storage sync and reports accurate failure when sync status is error", async () => {
    const editor = new Editor(sampleDoc());
    const store = vi.fn();
    const flush = vi.fn().mockImplementation(async () => {
      editor.set({ status: { state: "error", detail: "Storage does not answer. Trying again" } });
    });
    editor.openText = { store } as never;
    editor.sync = { flush } as never;

    const Boom = () => { throw new Error("Simulated render crash"); };
    const host = document.createElement("div");
    document.body.append(host);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = createRoot(host);
    try {
      flushSync(() => {
        root.render(createElement(ErrorBoundary, { editor, children: createElement(Boom) }));
      });
      expect(store).toHaveBeenCalledWith(true);
      expect(flush).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        const el = host.querySelector('[data-testid="error-boundary"]');
        expect(el?.getAttribute("data-flush-state")).toBe("failed");
        expect(el?.textContent).toContain("Changes could not be flushed automatically.");
        expect(el?.textContent).not.toContain("flushed to storage");
      });
    } finally {
      root.unmount();
      spy.mockRestore();
    }
  });
});
