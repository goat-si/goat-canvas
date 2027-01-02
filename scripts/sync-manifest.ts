#!/usr/bin/env node
/** Writes the tools of `src/mcp/schemas.ts` into `goat-app.json`. `tests/mcp/server.test.ts` checks that the two are equal. */
import { readFileSync, writeFileSync } from "node:fs";
import { TOOLS } from "../src/mcp/schemas.ts";

const path = new URL("../goat-app.json", import.meta.url);
const manifest = JSON.parse(readFileSync(path, "utf8")) as { mcp: { tools: unknown } };
manifest.mcp.tools = TOOLS.map(({ name, description, readOnly, annotations, inputSchema }) => ({ name, description, readOnly, annotations, inputSchema }));
writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
