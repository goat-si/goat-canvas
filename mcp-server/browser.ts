import { type ChildProcess, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const FLAGS = ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--remote-debugging-pipe"];
/** Starting a browser takes most of a second, so it stays for the next pictures, and goes when nobody asks any more. */
const IDLE_MS = 60_000;
const CALL_MS = 30_000;
/** How long a browser may take to end before it is made to. */
const END_MS = 2000;

interface Answer {
  readonly id?: number;
  readonly method?: string;
  readonly sessionId?: string;
  readonly params?: unknown;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}
type Waiting = { readonly resolve: (value: Record<string, unknown>) => void; readonly reject: (error: Error) => void };
export interface View {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  /** Leaves out the white ground. */
  readonly clear?: boolean;
}

/**
 * One headless browser that draws pages of this process. It is driven through two pipes that only this process holds. A debugging
 * port would let every program on the machine in.
 */
class Browser {
  private readonly child: ChildProcess;
  private readonly profile: string;
  private readonly waiting = new Map<number, Waiting>();
  private readonly loads = new Map<string, Waiting>();
  private readonly ended: Promise<void>;
  private serial = 0;
  /** Parts of an answer whose end has not come yet. A large picture comes in hundreds of them. */
  private rest: string[] = [];
  private gone: Error | null = null;
  private stopping: Promise<void> | null = null;

  constructor(path: string, profile: string) {
    this.profile = profile;
    this.child = spawn(path, [...FLAGS, `--user-data-dir=${join(profile, "profile")}`, "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const stop = (why: string) => void this.stop(new Error(why));
    this.ended = new Promise((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.once("error", () => resolve());
    });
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
    let from = 0;
    for (let end = text.indexOf("\0"); end >= 0; end = text.indexOf("\0", from)) {
      this.rest.push(text.slice(from, end));
      this.take(JSON.parse(this.rest.join("")) as Answer);
      this.rest = [];
      from = end + 1;
    }
    if (from < text.length) this.rest.push(text.slice(from));
  }
  private take(answer: Answer): void {
    const load = answer.sessionId === undefined ? undefined : this.loads.get(answer.sessionId);
    if (answer.method === "Page.loadEventFired") load?.resolve({});
    if (answer.method === "Inspector.targetCrashed") load?.reject(new Error("The page has crashed"));
    const waiting = answer.id === undefined ? undefined : this.waiting.get(answer.id);
    if (!waiting) return;
    this.waiting.delete(answer.id!);
    if (answer.error) waiting.reject(new Error(answer.error.message));
    else waiting.resolve(answer.result ?? {});
  }

  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.gone) return Promise.reject(this.gone);
    const id = (this.serial += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => void this.stop(new Error(`The browser did not answer ${method}`)), CALL_MS);
      const done = <T>(next: (value: T) => void) => (value: T) => {
        clearTimeout(timer);
        next(value);
      };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      (this.child.stdio[3] as Socket).write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  /** Opens a page of `html` with this view, lets `work` use it, and closes it. */
  async page<T>(html: string, view: View, work: (send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
    const file = join(this.profile, `page-${(this.serial += 1)}.html`);
    await writeFile(file, html);
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    try {
      const { sessionId } = (await this.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
      const send = (method: string, params?: Record<string, unknown>) => this.send(method, params, sessionId);
      await send("Page.enable");
      await send("Emulation.setDeviceMetricsOverride", { width: view.width, height: view.height, deviceScaleFactor: view.scale, mobile: false });
      if (view.clear) await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<Record<string, unknown>>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("The page did not load")), CALL_MS);
        this.loads.set(sessionId, { resolve, reject });
        send("Page.navigate", { url: pathToFileURL(file).href }).catch(reject);
      }).finally(() => {
        clearTimeout(timer);
        this.loads.delete(sessionId);
      });
      return await work(send);
    } finally {
      await Promise.allSettled([this.send("Target.closeTarget", { targetId }), rm(file, { force: true })]);
    }
  }

  /** Ends the browser. The answer comes when it is gone and its profile with it. */
  stop(why: Error): Promise<void> {
    return (this.stopping ??= this.end(why));
  }
  private async end(why: Error): Promise<void> {
    this.gone = why;
    for (const waiting of [...this.waiting.values(), ...this.loads.values()]) waiting.reject(why);
    this.waiting.clear();
    // This process waits for the end, so that nothing is left behind.
    this.child.ref();
    this.child.kill();
    const late = setTimeout(() => this.child.kill("SIGKILL"), END_MS);
    await this.ended;
    clearTimeout(late);
    // Helpers of the browser can still write for a moment.
    await rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    open.delete(this);
  }
  /** The same at the end of this process, when nothing can be waited for. */
  drop(): void {
    this.child.kill("SIGKILL");
    try {
      rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // It is a folder for temporary files.
    }
  }
}

/** Every browser that is not gone yet, also one that is about to end. */
const open = new Set<Browser>();
interface Shared {
  readonly path: string;
  readonly browser: Promise<Browser>;
  opened?: Browser;
}
let current: Shared | null = null;
let users = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

/** Ends the shared browser. The next picture starts a new one. */
export async function closeBrowser(): Promise<void> {
  clearTimeout(idle);
  await current?.browser.catch(() => null);
  current = null;
  await Promise.all([...open].map((browser) => browser.stop(new Error("The browser was closed"))));
}
process.once("exit", () => {
  for (const browser of open) browser.drop();
});

async function start(path: string): Promise<Browser> {
  const folder = await mkdtemp(join(tmpdir(), "goat-canvas-"));
  try {
    const browser = new Browser(path, folder);
    open.add(browser);
    return browser;
  } catch (error) {
    // A file that is no program fails at once, and not with an event.
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}
/** Pictures that are asked for at the same time wait for the same browser. */
function shared(path: string): Promise<Browser> {
  if (current?.path === path && current.opened?.isUsable !== false) return current.browser;
  const next: Shared = { path, browser: start(path) };
  current = next;
  next.browser.then((browser) => {
    next.opened = browser;
  }, () => {
    if (current === next) current = null;
  });
  return next.browser;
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
