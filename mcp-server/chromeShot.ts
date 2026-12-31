import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { exportInlineHtml } from "../src/core/codegen.ts";
import { rootIdOf } from "../src/core/tree.ts";
import type { CanvasDoc } from "../src/core/types.ts";
import { ToolError } from "../src/mcp/engine.ts";

const run = promisify(execFile);
const PLACES: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge"],
  win32: ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"],
};

async function findChrome(): Promise<string> {
  for (const path of [process.env.CHROME_PATH, ...(PLACES[process.platform] ?? [])]) {
    if (path && (await access(path).then(() => true, () => false))) return path;
  }
  throw new ToolError("needs_browser", "A screenshot of a document file needs Chrome, Chromium or Edge. Install one or set CHROME_PATH");
}

const MAX_SIDE = 8192;

/** Draws with an installed browser, because this process has none. The page holds checked content and no script from it. */
export async function chromeScreenshot(doc: CanvasDoc, id: string, scale: 1 | 2 | 3): Promise<{ dataUrl: string; width: number; height: number }> {
  const chrome = await findChrome();
  const frameId = rootIdOf(doc, id)!;
  const frame = doc.frames[frameId]!;
  const folder = await mkdtemp(join(tmpdir(), "goat-canvas-"));
  try {
    const page = join(folder, "page.html");
    const picture = join(folder, "picture.png");
    // The layer is marked by an attribute, which the document itself can never contain, and measured in a first run.
    const marked: CanvasDoc = { ...doc, nodes: { ...doc.nodes, [id]: { ...doc.nodes[id]!, attrs: { ...doc.nodes[id]!.attrs, "data-goat-target": "" } } } };
    const html = (style: string, script = "") => `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-goat'"><style>html,body{margin:0;overflow:hidden}${style}</style>${exportInlineHtml(marked, frameId)}${script}`;
    const start = async (extra: string[], width: number, height: number) => run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${join(folder, "profile")}`, `--force-device-scale-factor=${scale}`, `--window-size=${width},${height}`, ...extra, pathToFileURL(page).href], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    let box = { x: 0, y: 0, width: frame.width, height: frame.height };
    if (id !== frameId) {
      await writeFile(page, html("", `<script nonce="goat">const r=document.querySelector("[data-goat-target]").getBoundingClientRect();document.title=JSON.stringify([r.x,r.y,r.width,r.height])</script>`));
      const { stdout } = await start(["--dump-dom"], frame.width, frame.height);
      const [x, y, width, height] = JSON.parse(/<title>(\[[^<]*\])<\/title>/.exec(stdout)?.[1] ?? "[0,0,0,0]") as [number, number, number, number];
      if (!width || !height) throw new ToolError("screenshot_failed", "A hidden or empty layer has no picture");
      box = { x, y, width: Math.ceil(width), height: Math.ceil(height) };
    }
    if (box.width * scale > MAX_SIDE || box.height * scale > MAX_SIDE) {
      throw new ToolError("screenshot_failed", `The image would be larger than ${MAX_SIDE} px on one side`);
    }
    await writeFile(page, html(`body{position:absolute;left:${-box.x}px;top:${-box.y}px}`));
    await start([`--screenshot=${picture}`], box.width, box.height);
    const data = await readFile(picture);
    return { dataUrl: `data:image/png;base64,${data.toString("base64")}`, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
