import { createDemoDoc } from "../core/seed.ts";
import { openBridge } from "../mcp/bridge.ts";
import { createEngine } from "../mcp/engine.ts";
import { drawPicture } from "../renderer/picture.ts";
import { snapshot } from "../renderer/snapshot.ts";
import type { Editor } from "../state/editor.ts";
import { agentHost } from "./agentHost.ts";
import { selectStorage } from "../storage/select.ts";
import { DocSync } from "../storage/sync.ts";
import { errorCode } from "../storage/types.ts";

/** Connects the editor to storage and to agents for the life of the page. */
export class Session {
  private readonly editor: Editor;
  private sync: DocSync | null = null;
  private closeBridge: () => void = () => {};

  constructor(editor: Editor) {
    this.editor = editor;
  }

  async start(): Promise<void> {
    const { editor } = this;
    editor.set({ phase: { name: "loading" } });
    const storage = await selectStorage();
    const sync = new DocSync(storage, {
      getDoc: () => editor.state.doc,
      adopt: (doc, changed, replaced) => editor.adopt(doc, changed, replaced),
      typingGuard: () => editor.typingGuard(),
      onStatus: (status) => editor.set({ status }),
      onConflict: (notice) => editor.addConflict(notice),
    });
    editor.set({ storage: { kind: storage.kind, optimistic: storage.optimistic } });
    try {
      const { doc, empty, problems } = await sync.load(createDemoDoc);
      editor.load(empty ? createDemoDoc() : doc);
      for (const problem of problems) editor.toast(problem, { tone: "error" });
    } catch (error) {
      storage.close();
      editor.set({ phase: { name: "failed", detail: errorCode(error) } });
      return;
    }
    this.sync = sync;
    editor.sync = sync;
    editor.onDocChange = (source) => {
      if (source !== "remote") sync.noteChange();
    };
    sync.start();
    void editor.discoverConflicts();
    this.closeBridge = openBridge(createEngine(agentHost(editor, sync, {
      screenshot: (id, scale) => snapshot(editor.state.doc, id, scale),
      picture: (request) => drawPicture(editor.state.doc, request),
    })));
    document.addEventListener("visibilitychange", this.onHide);
    addEventListener("pagehide", this.onHide);
    // A save that begins at pagehide does not arrive when the page is loaded again. Here it has the time until the next page answers.
    addEventListener("beforeunload", this.onHide);
  }

  private readonly onHide = ({ type }: Event): void => {
    const isLeaving = type !== "visibilitychange";
    if (!isLeaving && document.visibilityState !== "hidden") return;
    this.editor.openText?.store(isLeaving);
    void this.sync?.flush(isLeaving);
  };

  stop(): void {
    this.closeBridge();
    void this.sync?.flush();
    this.sync?.stop();
    document.removeEventListener("visibilitychange", this.onHide);
    removeEventListener("pagehide", this.onHide);
    removeEventListener("beforeunload", this.onHide);
  }
}
