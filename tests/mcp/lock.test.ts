import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withLock } from "../../mcp-server/fileHost.ts";

let folder = "";
let path = "";
const LONG_AGO = new Date(Date.now() - 3_600_000);

describe("the lock of a document file", () => {
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "goat-canvas-lock-"));
    path = join(folder, "design.json");
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it("is left alone by an owner that has lost it, and that owner may not write any more", async () => {
    await expect(withLock(path, async (held) => {
      await held();
      await rm(`${path}.lock`, { recursive: true });
      await writeFile(`${path}.lock`, "someone else");
      await held();
    })).rejects.toThrow(/taken over/);
    expect(await readFile(`${path}.lock`, "utf8")).toBe("someone else");
  });

  it("is taken over from a crashed owner by one waiter at a time, and leaves nothing behind", async () => {
    for (let round = 0; round < 10; round += 1) {
      await writeFile(`${path}.lock`, `dead-${round}`);
      await utimes(`${path}.lock`, LONG_AGO, LONG_AGO);
      let inside = 0;
      let most = 0;
      let done = 0;
      await Promise.all(Array.from({ length: 12 }, () => withLock(path, async (held) => {
        inside += 1;
        most = Math.max(most, inside);
        await new Promise((resolve) => setTimeout(resolve, 1));
        await held();
        inside -= 1;
        done += 1;
      })));
      expect([most, done]).toEqual([1, 12]);
    }
    expect(await readdir(folder)).toEqual([]);
  }, 30_000);

  it("is also freed when the process that was taking it over crashed itself", async () => {
    for (const name of ["design.json.lock", "design.json.lock.claim-dead"]) {
      await writeFile(join(folder, name), "dead");
      await utimes(join(folder, name), LONG_AGO, LONG_AGO);
    }
    expect(await withLock(path, async () => "in")).toBe("in");
    expect(await readdir(folder)).toEqual([]);
  });

  it("replaces a folder that an older version left as its lock, and never waits without an end", async () => {
    await mkdir(`${path}.lock`);
    await utimes(`${path}.lock`, LONG_AGO, LONG_AGO);
    expect(await withLock(path, async () => "in")).toBe("in");
    expect(await readdir(folder)).toEqual([]);
  }, 8000);
});
