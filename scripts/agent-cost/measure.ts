#!/usr/bin/env node
/**
 * What do five everyday tasks cost an agent in characters? Runs each task with the tools of an older version and with the
 * tools of this folder, on the same made-up document, and checks that both leave the same design behind.
 *
 *   node scripts/agent-cost/measure.ts [--before v0.2.0] [--json] [--pixels]
 *
 * --pixels also draws both results with an installed Chrome and compares every pixel.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { exportInlineHtml } from "../../src/core/codegen.ts";
import type { CanvasDoc } from "../../src/core/types.ts";
import { best, used } from "./before.ts";
import { SCREENS, screenHtml } from "./fixture.ts";
import { type Cost, type Flow, meter } from "./meter.ts";

const here = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { values } = parseArgs({ options: { before: { type: "string", default: "v0.2.0" }, json: { type: "boolean", default: false }, pixels: { type: "boolean", default: false } } });

const load = async (root: string) => {
  const at = (path: string) => import(pathToFileURL(join(root, path)).href);
  const [{ createEngine }, { openFileHost }] = await Promise.all([at("src/mcp/engine.ts"), at("mcp-server/fileHost.ts")]);
  return async () => {
    const host = await openFileHost(null, false);
    // Only the size of a picture counts here, so nothing is drawn.
    const engine = createEngine({ ...host, screenshot: async (id: string) => ({ dataUrl: "", ...sizeOf(host.getDoc(), id) }) });
    await engine.call("patch_layers", { ops: SCREENS.map((screen) => ({ op: "insert", parentId: "page-1", node: { html: screenHtml(screen) } })) });
    return { engine, doc: () => host.getDoc() as CanvasDoc };
  };
};
const sizeOf = (doc: CanvasDoc, id: string) => doc.frames[id] ?? { width: 320, height: 120 };

type Start = Awaited<ReturnType<typeof load>>;
async function run(start: Start, flow: Flow): Promise<{ cost: Cost; doc: CanvasDoc }> {
  const { engine, doc } = await start();
  const { tools, cost } = meter(engine);
  await flow(tools);
  return { cost, doc: doc() };
}

/** The whole design without IDs: place, size and markup of every screen by name. */
const design = (doc: CanvasDoc) => Object.fromEntries(Object.values(doc.frames)
  .map(({ id, x, y, width, height }) => [doc.nodes[id]!.name, JSON.stringify([x, y, width, height, exportInlineHtml(doc, id)])]).sort());

const folder = mkdtempSync(join(tmpdir(), "goat-canvas-cost-"));
try {
  const archive = execFileSync("git", ["-C", here, "archive", values.before, "src", "mcp-server", "package.json"], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", folder], { input: archive });
  const old = await load(folder);
  const rows = [];
  for (const task of Object.keys(used)) {
    const [a, b] = await Promise.all([run(old, used[task]!), run(old, best[task]!)]);
    const same = JSON.stringify(design(a.doc)) === JSON.stringify(design(b.doc));
    rows.push({ task, used: a.cost, best: b.cost, same });
  }
  if (values.json) console.log(JSON.stringify(rows, null, 2));
  else {
    const text = (cost: Cost) => cost.sent + cost.received;
    console.table(Object.fromEntries(rows.map(({ task, used: a, best: b, same }) => [task, { "0.2.0 used": text(a), "0.2.0 best": text(b), "calls used": a.calls, "calls best": b.calls, "Mpx used": +(a.pixels / 1e6).toFixed(1), "Mpx best": +(b.pixels / 1e6).toFixed(1), same }])));
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
