import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const FLAGS = ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--remote-debugging-pipe"];
/** Starting a browser takes most of a second, so it stays for the next pictures, and goes when nobody asks any more. */
const IDLE_MS = 60_000;
const CALL_MS = 30_000;

interface Answer {
  readonly id?: number;
  readonly method?: string;
  readonly sessionId?: string;
  readonly params?: unknown;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}
type Waiting = { readonly resolve: (value: Record<string, unknown>) => void; readonly reject: (error: Error) => void };

/**
 * One headless browser that draws pages of this process. It is driven through two pipes that only this process holds. A debugging
 * port would let every program on the machine in.
 */
class Browser {
  private readonly child: ChildProcess;
  private readonly profile: string;
  private readonly waiting = new Map<number, Waiting>();
  private readonly loads = new Map<string, () => void>();
  private serial = 0;
  private rest = "";
  private gone: Error | null = null;

  constructor(path: string, profile: string) {
    this.profile = profile;
    this.child = spawn(path, [...FLAGS, `--user-data-dir=${join(profile, "profile")}`, "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const stop = (why: string) => this.stop(new Error(why));
    this.child.once("error", (error) => stop(error.message));
    this.child.once("exit", () => stop("The browser has ended"));
    const [, , , input, output] = this.child.stdio as unknown as [null, null, null, Socket, Socket];
    input.on("error", (error) => stop(error.message));
    output.setEncoding("utf8");
    output.on("data", (text: string) => this.read(text));
    // An open browser must not keep this process alive.
    this.child.unref();
    input.unref?.();
    output.unref?.();
  }

  get isUsable(): boolean {
    return this.gone === null;
  }

  private read(text: string): void {
    const parts = (this.rest + text).split("\0");
    this.rest = parts.pop()!;
    for (const part of parts) {
      const answer = JSON.parse(part) as Answer;
      if (answer.method === "Page.loadEventFired" && answer.sessionId) this.loads.get(answer.sessionId)?.();
      const waiting = answer.id === undefined ? undefined : this.waiting.get(answer.id);
      if (!waiting) continue;
      this.waiting.delete(answer.id!);
      if (answer.error) waiting.reject(new Error(answer.error.message));
      else waiting.resolve(answer.result ?? {});
    }
  }

  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.gone) return Promise.reject(this.gone);
    const id = (this.serial += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new Error(`The browser did not answer ${method}`)), CALL_MS);
      const done = <T>(next: (value: T) => void) => (value: T) => {
        clearTimeout(timer);
        next(value);
      };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      (this.child.stdio[3] as Socket).write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  /** Opens a page of `html` with this view, lets `work` use it, and closes it. */
  async page<T>(html: string, view: { readonly width: number; readonly height: number; readonly scale: number }, work: (send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
    const file = join(this.profile, `page-${(this.serial += 1)}.html`);
    await writeFile(file, html);
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    try {
      const { sessionId } = (await this.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
      const send = (method: string, params?: Record<string, unknown>) => this.send(method, params, sessionId);
      await send("Page.enable");
      await send("Emulation.setDeviceMetricsOverride", { width: view.width, height: view.height, deviceScaleFactor: view.scale, mobile: false });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("The page did not load")), CALL_MS);
        this.loads.set(sessionId, () => {
          clearTimeout(timer);
          resolve();
        });
        send("Page.navigate", { url: pathToFileURL(file).href }).catch((error: Error) => {
          clearTimeout(timer);
          reject(error);
        });
      }).finally(() => this.loads.delete(sessionId));
      return await work(send);
    } finally {
      await Promise.allSettled([this.send("Target.closeTarget", { targetId }), rm(file, { force: true })]);
    }
  }

  stop(why: Error): void {
    if (this.gone) return;
    this.gone = why;
    this.child.kill();
    for (const waiting of this.waiting.values()) waiting.reject(why);
    this.waiting.clear();
    void rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

let current: { readonly path: string; readonly browser: Promise<Browser> } | null = null;
let users = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

/** Ends the shared browser. The next picture starts a new one. */
export async function closeBrowser(): Promise<void> {
  clearTimeout(idle);
  const open = current;
  current = null;
  (await open?.browser.catch(() => null))?.stop(new Error("The browser was closed"));
}
process.once("exit", () => void current?.browser.then((browser) => browser.stop(new Error("The process ends"))));

async function shared(path: string): Promise<Browser> {
  const open = await current?.browser.catch(() => null);
  if (open?.isUsable && current!.path === path) return open;
  const browser = mkdtemp(join(tmpdir(), "goat-canvas-")).then((folder) => new Browser(path, folder));
  current = { path, browser };
  return browser;
}

export interface View {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

async function use<T>(path: string, work: (browser: Browser) => Promise<T>): Promise<T> {
  clearTimeout(idle);
  users += 1;
  try {
    return await work(await shared(path));
  } finally {
    users -= 1;
    if (users === 0) {
      idle = setTimeout(() => void closeBrowser(), IDLE_MS);
      idle.unref();
    }
  }
}

/** Draws a page as PNG. */
export const drawPage = (path: string, html: string, view: View): Promise<Buffer> => use(path, (browser) => browser.page(html, view, async (send) => {
  const { data } = (await send("Page.captureScreenshot", { format: "png" })) as { data: string };
  return Buffer.from(data, "base64");
}));

/** Lays a page out and answers what `expression` gives in it. */
export const askPage = <T>(path: string, html: string, view: View, expression: string): Promise<T> => use(path, (browser) => browser.page(html, view, async (send) => {
  const { result } = (await send("Runtime.evaluate", { expression, returnByValue: true })) as { result: { value: T } };
  return result.value;
}));
