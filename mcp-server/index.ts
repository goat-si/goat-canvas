#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createEngine } from "../src/mcp/engine.ts";
import { openFileHost } from "./fileHost.ts";
import { serve } from "./stdio.ts";

const HELP = `goat-canvas-mcp: the GOAT Canvas tools over stdio, on a document file

  --doc <file>   Document to open, such as design.goatcanvas.json from Export in the app. It is created if it does not exist.
                 Without it, nothing is stored
  --demo         Start a new document with the demo artboards
  --help         Show this text

Screenshots need an installed Chrome, Chromium or Edge (or CHROME_PATH).`;

try {
  const { values } = parseArgs({ options: { doc: { type: "string" }, demo: { type: "boolean", default: false }, help: { type: "boolean", default: false } } });
  if (values.help) console.log(HELP);
  else await serve(createEngine(await openFileHost(values.doc ? resolve(values.doc) : null, values.demo)), process.stdin, process.stdout);
} catch (error) {
  console.error(`goat-canvas-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
