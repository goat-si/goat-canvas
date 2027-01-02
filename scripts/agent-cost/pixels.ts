import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { findChrome } from "../../mcp-server/chromeShot.ts";
import { exportInlineHtml } from "../../src/core/codegen.ts";
import type { CanvasDoc } from "../../src/core/types.ts";

const run = promisify(execFile);

/** Draws all artboards of a document below each other at full size and returns the picture file. */
async function draw(chrome: string, folder: string, name: string, doc: CanvasDoc): Promise<Buffer> {
  const boards = Object.values(doc.frames).sort((a, b) => doc.nodes[a.id]!.name.localeCompare(doc.nodes[b.id]!.name));
  const file = join(folder, `${name}.html`);
  await writeFile(file, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}</style>${boards.map(({ id, width, height }) => `<div style="width:${width}px;height:${height}px;overflow:hidden">${exportInlineHtml(doc, id)}</div>`).join("")}`);
  const size = `${Math.max(...boards.map(({ width }) => width))},${boards.reduce((sum, { height }) => sum + height, 0)}`;
  await run(chrome, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", `--user-data-dir=${join(folder, name)}`, `--window-size=${size}`, `--screenshot=${join(folder, `${name}.png`)}`, pathToFileURL(file).href], { timeout: 30_000 });
  return readFile(join(folder, `${name}.png`));
}

/** Whether the two documents of each pair look the same, pixel by pixel. */
export async function samePixels(pairs: readonly (readonly [CanvasDoc, CanvasDoc])[]): Promise<boolean[]> {
  const chrome = await findChrome();
  const folder = await mkdtemp(join(tmpdir(), "goat-canvas-pixels-"));
  try {
    const result: boolean[] = [];
    // One pair after another, so that at most two browsers run.
    for (const [i, pair] of pairs.entries()) {
      const [a, b] = await Promise.all(pair.map((doc, side) => draw(chrome, folder, `${i}-${side}`, doc)));
      result.push(a!.length > 1000 && a!.equals(b!));
    }
    return result;
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
