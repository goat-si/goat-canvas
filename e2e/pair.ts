import { readFile } from "node:fs/promises";
import type { BrowserContext, FrameLocator, Page } from "@playwright/test";
import { expect, RealIds } from "./support.ts";

/** What a tool call came to, as GOAT hands it to the agent. */
export interface Answer {
  readonly ok: boolean;
  readonly value?: any;
  readonly code?: string;
  readonly message?: string;
}
export interface Delay {
  readonly min: number;
  readonly max: number;
}
/** Two open pages of Canvas on one storage, each with an agent of its own. */
export interface Pair {
  readonly views: readonly (Page | FrameLocator)[];
  /** The real IDs of the layers that the agents have inserted. Calls use them by themselves. */
  readonly ids: RealIds;
  /** `at` is the moment to start, so that two calls start together. */
  call(side: number, name: string, args?: unknown, at?: number): Promise<Answer>;
  /** What the shared storage holds right now. */
  stored(key: string): Promise<any>;
  keys(prefix: string): Promise<string[]>;
  slow(delay: Delay): Promise<void>;
  /** Closes one of the windows at once. What it has sent already still arrives. */
  close(side: number): Promise<void>;
}

/** The policy a GOAT app frame runs under. */
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src blob: data:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-forms";

/**
 * GOAT's side for two windows: one storage that answers late, tells both windows about every change, and keeps the losing
 * value of a refused write as `conflict/<key>/<ms>` when the writer asks for it.
 */
const SHELL = `<!doctype html><title>Two windows</title><style>html,body{margin:0;height:100%}body{display:flex}iframe{border:0;flex:1;height:100%}</style>
<script>
  const cells = new Map(), ports = [], waiting = new Map(); let calls = 0, stamp = 0;
  window.host = {
    cells, delay: { min: 0, max: 4 },
    call(side, name, args) {
      const callId = ++calls;
      return new Promise((resolve) => { waiting.set(callId, resolve); ports[side].postMessage({ type: "goat.tool.call", callId, name, args }); });
    },
  };
  const late = () => new Promise((resolve) => setTimeout(resolve, host.delay.min + Math.random() * (host.delay.max - host.delay.min)));
  const revOf = (key) => (cells.get(key)?.value != null ? cells.get(key).rev : 0);
  const put = (key, value, side) => {
    const rev = (cells.get(key)?.rev ?? 0) + 1;
    cells.set(key, { value, rev });
    for (const port of ports) late().then(() => port?.postMessage({ type: "goat.storage.event", event: "kv_changed", key, rev, op: value === null ? "delete" : "set", source: "window-" + side }));
    return rev;
  };
  const storage = {
    get: ({ key }) => cells.get(key)?.value ?? null,
    getWithRev: ({ key }) => (revOf(key) ? { ...cells.get(key) } : null),
    set({ key, value, expectedRev, keepConflict }, side) {
      if (expectedRev !== undefined && expectedRev !== revOf(key)) {
        stamp = Math.max(Date.now(), stamp + 1);
        const conflictKey = keepConflict ? "conflict/" + key + "/" + stamp : undefined;
        if (conflictKey) put(conflictKey, value, side);
        throw { code: "conflict", conflictKey };
      }
      return { rev: put(key, value, side) };
    },
    delete({ key, expectedRev }, side) {
      if (expectedRev !== undefined && expectedRev !== revOf(key)) throw { code: "conflict" };
      const had = revOf(key) > 0;
      if (had) put(key, null, side);
      return had;
    },
    keys: ({ prefix = "" }) => [...cells.keys()].filter((key) => revOf(key) && key.startsWith(prefix)),
  };
  addEventListener("message", (event) => {
    if (event.data?.type !== "goat.bridge.hello") return;
    const side = [...document.querySelectorAll("iframe")].findIndex((frame) => frame.contentWindow === event.source);
    const port = ports[side] = event.ports[0];
    port.onmessage = async ({ data }) => {
      if (data.type === "goat.tool.result") return waiting.get(data.callId)(data);
      await late();
      let answer;
      try { answer = { id: data.id, ok: true, value: storage[data.op](data.args, side) }; }
      catch (error) { answer = { id: data.id, ok: false, ...error }; }
      await late();
      port.postMessage(answer);
    };
  });
</script><iframe id="app0" sandbox="allow-scripts allow-forms" src="/__app"></iframe><iframe id="app1" sandbox="allow-scripts allow-forms" src="/__app"></iframe>`;

const BRIDGE = `<script>(() => {
  const channel = new MessageChannel(), port = channel.port1, pending = new Map(), handlers = new Map(); let seq = 0, changed = [];
  const call = (op, args) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); port.postMessage({ id, op, args }); });
  port.onmessage = async ({ data }) => {
    if (data.type === "goat.storage.event") return changed.forEach((fn) => fn(data));
    if (data.type === "goat.tool.call") {
      try { port.postMessage({ type: "goat.tool.result", callId: data.callId, ok: true, value: await handlers.get(data.name)(data.args) }); }
      catch (error) { port.postMessage({ type: "goat.tool.result", callId: data.callId, ok: false, code: error.code, message: error.message }); }
      return;
    }
    const { resolve, reject } = pending.get(data.id);
    data.ok ? resolve(data.value) : reject(Object.assign(new Error(data.code), data.conflictKey ? { conflictKey: data.conflictKey } : {}));
  };
  window.goat = {
    storage: {
      get: (key) => call("get", { key }), getWithRev: (key) => call("getWithRev", { key }), keys: (prefix) => call("keys", { prefix }),
      set: (key, value, options = {}) => call("set", { key, value, expectedRev: options.expectedRev, keepConflict: options.keepConflict }),
      delete: (key, options = {}) => call("delete", { key, expectedRev: options.expectedRev }),
      onChange: (fn) => { changed.push(fn); return () => (changed = changed.filter((item) => item !== fn)); },
    },
    tools: { handle: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name); } },
  };
  parent.postMessage({ type: "goat.bridge.hello" }, "*", [channel.port2]);
})()</script>`;

const ready = (views: Pair["views"]) => Promise.all(views.map(async (view) => {
  await expect(view.locator('[data-layer-id="demo-hero"]')).toBeVisible();
  await expect(view.getByTestId("save-status")).toHaveText("Saved");
}));

/** Lets the agents go on with the IDs that they were answered with. */
function withIds(pair: Omit<Pair, "ids">): Pair {
  const ids = new RealIds();
  return {
    ...pair, ids,
    async call(side, name, args, at) {
      const answer = await pair.call(side, name, ids.in(args), at);
      ids.learn(answer.value);
      return answer;
    },
  };
}

/** Both windows open at the same moment on a storage that is still empty. */
export async function embeddedPair(page: Page): Promise<Pair> {
  const html = await readFile("dist/index.html", "utf8");
  await page.route("**/__shell", (route) => route.fulfill({ contentType: "text/html", body: SHELL }));
  await page.route("**/__app", (route) => route.fulfill({ contentType: "text/html", headers: { "content-security-policy": CSP }, body: html.replace(/<!doctype html>/i, (doctype) => doctype + BRIDGE) }));
  await page.setViewportSize({ width: 2400, height: 900 });
  await page.goto("/__shell");
  const views = [page.frameLocator("#app0"), page.frameLocator("#app1")];
  await ready(views);
  return withIds({
    views,
    call: (side, name, args = {}, at = 0) => page.evaluate(async ([n, tool, input, start]) => {
      if (start) await new Promise((resolve) => setTimeout(resolve, start - Date.now()));
      return (window as any).host.call(n, tool, input);
    }, [side, name, args, at] as const),
    stored: (key) => page.evaluate((at) => JSON.parse((window as any).host.cells.get(at)?.value ?? "null"), key),
    keys: (prefix) => page.evaluate((at) => [...(window as any).host.cells].filter(([key, cell]) => key.startsWith(at) && cell.value !== null).map(([key]) => key), prefix),
    slow: (delay) => page.evaluate((next) => void ((window as any).host.delay = next), delay),
    close: (side) => page.evaluate((at) => document.querySelector("#app" + at)!.remove(), side),
  });
}

/** Two tabs of a plain browser, opened at the same moment on an empty IndexedDB. */
export async function standalonePair(context: BrowserContext): Promise<Pair> {
  // A write whose answer comes late. The other tab hears of it just as late.
  await context.addInitScript(() => {
    (window as any).saveDelay = { min: 0, max: 0 };
    const { set, get } = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete")!;
    Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
      configurable: true, get,
      set(this: IDBTransaction, listener: ((event: Event) => void) | null) {
        set!.call(this, listener && ((event: Event) => {
          const { min, max } = (window as any).saveDelay;
          if (max > 0) setTimeout(() => listener.call(this, event), min + Math.random() * (max - min));
          else listener.call(this, event);
        }));
      },
    });
  });
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all(pages.map((page) => page.goto("/")));
  await ready(pages);
  const open = () => pages.filter((page) => !page.isClosed());
  const rows = () => open()[0]!.evaluate(() => new Promise<{ key: string; value: string | null }[]>((resolve, reject) => {
    const opened = indexedDB.open("goat-canvas", 1);
    opened.onerror = () => reject(opened.error);
    opened.onsuccess = () => {
      const all = opened.result.transaction("records").objectStore("records").getAll();
      all.onsuccess = () => {
        opened.result.close();
        resolve(all.result);
      };
    };
  }));
  return withIds({
    views: pages,
    call: (side, name, args = {}, at = 0) => pages[side]!.evaluate(async ([tool, input, start]) => {
      if (start) await new Promise((resolve) => setTimeout(resolve, start - Date.now()));
      return window.__GOAT_APP_MCP__!.call(tool, input)
        .then((value) => ({ ok: true, value }), (error) => ({ ok: false, code: error.code, message: error.message + JSON.stringify(error.details ?? {}) }));
    }, [name, args, at] as const),
    stored: async (key) => JSON.parse((await rows()).find((row) => row.key === key)?.value ?? "null"),
    keys: async (prefix) => (await rows()).filter((row) => row.key.startsWith(prefix) && row.value !== null).map((row) => row.key),
    close: (side) => pages[side]!.close(),
    slow: async (delay) => void await Promise.all(open().map((page) => page.evaluate((next) => void ((window as any).saveDelay = next), delay))),
  });
}
