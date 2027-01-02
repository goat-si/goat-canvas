#!/usr/bin/env node
/**
 * What do five everyday tasks cost an agent in characters? Runs each task with the tools of an older version, as agents used
 * them and in the cheapest way, and with the tools of this folder. All start from the same made-up document and have to leave
 * the same design behind. Exits with 1 if they do not.
 *
 *   node scripts/agent-cost/measure.ts [--before v0.2.0] [--json] [--pixels]
 *
 * "used" and "best" are the two ways with the older version. "no names" are the same screens without names for their layers, and an
 * agent that has to look first.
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
import { cropOf, type PictureRequest, planPicture } from "../../src/core/picture.ts";
import { rootIdOf } from "../../src/core/tree.ts";
import type { CanvasDoc } from "../../src/core/types.ts";
import { estimateDocLayout } from "../../src/renderer/snapshot.ts";
import { after } from "./after.ts";
import { best, used } from "./before.ts";
import { samePixels } from "./pixels.ts";
import { SCREENS, screenHtml, withoutNames } from "./fixture.ts";
import { looking } from "./looking.ts";
import { type Cost, type Flow, meter } from "./meter.ts";

const here = join(dirname(fileURLToPath(import.meta.url)), "../..");
const { values } = parseArgs({ options: { before: { type: "string", default: "v0.2.0" }, json: { type: "boolean", default: false }, pixels: { type: "boolean", default: false } } });

const load = async (root: string) => {
  const at = (path: string) => import(pathToFileURL(join(root, path)).href);
  const [{ createEngine }, { openFileHost }] = await Promise.all([at("src/mcp/engine.ts"), at("mcp-server/fileHost.ts")]);
  return async (named = true) => {
    const host = await openFileHost(null, false);
    // Only the size of a picture counts here, so nothing is drawn.
    const engine = createEngine({
      ...host, screenshot: async (id: string, scale: number) => ({ dataUrl: "", ...sizeOf(host.getDoc(), { ids: [id], scale }) }),
      picture: async (request: PictureRequest) => ({ dataUrl: "", ...sizeOf(host.getDoc(), request) }),
    });
    await engine.call("patch_layers", { ops: SCREENS.map((screen) => ({ op: "insert", parentId: "page-1", node: { html: named ? screenHtml(screen) : withoutNames(screenHtml(screen)) } })) });
    return { engine, doc: () => host.getDoc() as CanvasDoc };
  };
};
/** Layers are estimated, because nothing is laid out here. */
function sizeOf(doc: CanvasDoc, request: PictureRequest) {
  const boxes = request.ids.map((id) => {
    const frame = doc.frames[rootIdOf(doc, id)!]!;
    return cropOf(frame, estimateDocLayout(doc, frame.id).get(id)!, request)!;
  });
  return planPicture(boxes, request);
}

type Start = Awaited<ReturnType<typeof load>>;
async function run(start: Start, flow: Flow, named = true): Promise<{ cost: Cost; doc: CanvasDoc }> {
  const { engine, doc } = await start(named);
  const { tools, cost } = meter(engine);
  await flow(tools);
  return { cost, doc: doc() };
}

/** The whole design without IDs: place, size and markup of every screen by name. */
const design = (doc: CanvasDoc) => JSON.stringify(Object.values(doc.frames)
  .map(({ id, x, y, width, height }) => [doc.nodes[id]!.name, x, y, width, height, exportInlineHtml(doc, id).replace(/ aria-label="[^"]*"/g, "")]).sort());

const folder = mkdtempSync(join(tmpdir(), "goat-canvas-cost-"));
try {
  const archive = execFileSync("git", ["-C", here, "archive", values.before, "src", "mcp-server", "package.json"], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", folder], { input: archive });
  const [old, now] = await Promise.all([load(folder), load(here)]);
  const rows = await Promise.all(Object.keys(used).map(async (task) => {
    const [a, b, c, d] = await Promise.all([run(old, used[task]!), run(old, best[task]!), run(now, after[task]!), run(now, looking[task]!, false)]);
    const same = [b, c, d].every((other) => design(a.doc) === design(other.doc));
    return { task, used: a.cost, best: b.cost, now: c.cost, looking: d.cost, same, docs: [a.doc, c.doc] as const };
  }));
  // In one session an agent looks each tool up once, and reads what the tools tell it to read first.
  const guide = async (start: Start, topics: readonly string[]) => {
    const { engine } = await start();
    const texts = await Promise.all(topics.map((topic) => engine.call("read_guide", { topic })));
    return texts.reduce((sum: number, text) => sum + JSON.stringify(text).length, 0);
  };
  const [oldGuide, newGuide] = await Promise.all([guide(old, ["canvas-instructions"]), guide(now, ["canvas-instructions", "short-edits"])]);
  const pixels = values.pixels ? await samePixels(rows.map((row) => row.docs)) : null;
  const report = rows.map(({ docs: _docs, ...row }, i) => ({ ...row, ...(pixels ? { pixels: pixels[i] } : {}) }));
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    const text = (cost: Cost) => cost.sent + cost.received;
    const less = (a: number, b: number) => `${Math.round((1 - b / a) * 1000) / 10}%`;
    const line = (a: number, b: number, c: number, d: number) => ({ "used": a, "best": b, "now": c, "less than used": less(a, c), "less than best": less(b, c), "now, no names": d, "less than used ": less(a, d) });
    const sum = (key: "used" | "best" | "now" | "looking", read: (cost: Cost) => number) => report.reduce((total, row) => total + read(row[key]), 0);
    console.log(`Characters sent and received, ${values.before} against this folder`);
    console.table(Object.fromEntries([
      ...report.map((row) => [row.task, { ...line(text(row.used), text(row.best), text(row.now), text(row.looking)), "same design": row.same, ...(pixels ? { "same pixels": (row as { pixels?: boolean }).pixels } : {}) }]),
      ["all five", line(sum("used", text), sum("best", text), sum("now", text), sum("looking", text))],
      ["all five, definitions, guides", line(...([["used", oldGuide], ["best", oldGuide], ["now", newGuide], ["looking", newGuide]] as const).map(([key, guides]) => {
        const definitions: Record<string, number> = Object.assign({}, ...report.map((row) => row[key].definitions));
        return sum(key, text) + guides + Object.values(definitions).reduce((total, size) => total + size, 0);
      }) as [number, number, number, number])],
      ["picture pixels", line(sum("used", (cost) => cost.pixels), sum("best", (cost) => cost.pixels), sum("now", (cost) => cost.pixels), sum("looking", (cost) => cost.pixels))],
    ]));
    console.log(`Largest answer now: ${Math.max(...report.flatMap((row) => [row.now.largest.size, row.looking.largest.size]))} characters`);
  }
  if (report.some((row) => !row.same || (row as { pixels?: boolean }).pixels === false)) process.exitCode = 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
