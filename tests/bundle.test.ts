import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

/** GOAT installs `dist/index.html` from the commit as it is, so a stale or split bundle would ship. */
it("the committed bundle is one file, loads nothing, and is built from this source", async () => {
  const folder = await mkdtemp(join(tmpdir(), "goat-canvas-build-"));
  try {
    await promisify(execFile)(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", folder, "--emptyOutDir", "--logLevel", "error"], { env: { ...process.env, NODE_ENV: "production" } });
    expect(await readdir(folder)).toEqual(["index.html"]);
    const fresh = await readFile(join(folder, "index.html"), "utf8");
    expect(fresh).not.toMatch(/<(script|link|img)[^>]+(src|href)="(?!data:)/);
    expect(fresh === (await readFile("dist/index.html", "utf8")), "run pnpm build and commit dist/index.html").toBe(true);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);
