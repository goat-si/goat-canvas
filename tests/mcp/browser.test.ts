import { spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeBrowser, drawPage } from "../../mcp-server/browser.ts";

/** Answers as a browser does, over the same two pipes, and notes what it is asked. `what` makes it fail or answer at length. */
const fake = (log: string, what: string) => `#!${process.execPath}
import { appendFileSync, createReadStream, createWriteStream, writeFileSync } from "node:fs";
const out = createWriteStream(null, { fd: 4 });
const note = (text) => appendFileSync(${JSON.stringify(log)}, text + "\\n");
note("start");
writeFileSync(process.argv.find((item) => item.startsWith("--user-data-dir=")).slice(16) + "-used", "x");
let rest = "";
createReadStream(null, { fd: 3, encoding: "utf8" }).on("data", (text) => {
  const parts = (rest + text).split("\\0");
  rest = parts.pop();
  for (const { id, method, params, sessionId } of parts.map((part) => JSON.parse(part))) {
    note(method + " " + JSON.stringify(params));
    const send = (answer) => out.write(JSON.stringify(answer) + "\\0");
    if (method === "Page.navigate" && ${JSON.stringify(what)} === "dies") process.exit(1);
    if (method === "Page.navigate" && ${JSON.stringify(what)} === "crashes") send({ method: "Inspector.targetCrashed", sessionId });
    else if (method === "Page.navigate") send({ method: "Page.loadEventFired", sessionId });
    const data = ${JSON.stringify(what)} === "large" ? "A".repeat(40_000_000) : "AAAA";
    send({ id, result: method === "Target.createTarget" ? { targetId: "t" } : method === "Target.attachToTarget" ? { sessionId: "s" + id } : method === "Page.captureScreenshot" ? { data } : {} });
  }
}).on("end", () => ${JSON.stringify(what)} !== "stubborn" && process.exit(0));
if (${JSON.stringify(what)} === "stubborn") process.on("SIGTERM", () => setInterval(() => {}, 1000));
`;

let folder = "";
let log = "";
const browser = async (what = "") => {
  const path = join(folder, "browser.mjs");
  await writeFile(path, fake(log, what));
  await chmod(path, 0o755);
  return path;
};
const view = { width: 10, height: 10, scale: 1 };
const asked = async (method: string) => (await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith(method));
const left = async () => (await readdir(folder)).filter((name) => name.startsWith("goat-canvas-"));

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "goat-browser-test-"));
  log = join(folder, "log");
  vi.stubEnv("TMPDIR", folder);
});
afterEach(async () => {
  await closeBrowser();
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

it("starts one browser for pictures that are asked for together, keeps it, and removes its folder at the end", async () => {
  const path = await browser();
  await Promise.all([1, 2, 3].map(() => drawPage(path, "<p>x</p>", view)));
  await drawPage(path, "<p>x</p>", { ...view, clear: true });
  expect(await asked("start")).toHaveLength(1);
  expect(await asked("Emulation.setDefaultBackgroundColorOverride")).toEqual(['Emulation.setDefaultBackgroundColorOverride {"color":{"r":0,"g":0,"b":0,"a":0}}']);
  expect(await left()).toHaveLength(1);
  await closeBrowser();
  expect(await left()).toEqual([]);
  await drawPage(path, "<p>x</p>", view);
  expect(await asked("start")).toHaveLength(2);
});

it.each(["dies", "crashes"])("says so at once if a page %s while it loads, and draws the next one", async (what) => {
  const start = Date.now();
  await expect(drawPage(await browser(what), "<p>x</p>", view)).rejects.toThrow(what === "dies" ? "The browser has ended" : "The page has crashed");
  expect(Date.now() - start).toBeLessThan(5000);
  await closeBrowser();
  expect(await left()).toEqual([]);
  expect((await drawPage(await browser(), "<p>x</p>", view)).length).toBe(3);
});

it("says so if the browser cannot be started", async () => {
  await expect(drawPage(join(folder, "nothing"), "<p>x</p>", view)).rejects.toThrow("ENOENT");
  await closeBrowser();
  expect(await left()).toEqual([]);
});

it("leaves nothing behind if the file is no program", async () => {
  const path = join(folder, "text");
  await writeFile(path, "not a program");
  await chmod(path, 0o755);
  await expect(drawPage(path, "<p>x</p>", view)).rejects.toThrow();
  await closeBrowser();
  expect(await left()).toEqual([]);
});

it("reads a large picture in time that grows with its size", async () => {
  const start = Date.now();
  expect((await drawPage(await browser("large"), "<p>x</p>", view)).length).toBe(30_000_000);
  expect(Date.now() - start).toBeLessThan(5000);
});

it.each([["input ends", ""], ["SIGTERM", ""], ["SIGINT", ""], ["input ends", "stubborn"], ["SIGTERM twice", "stubborn"]] as const)("the server leaves no browser and no folder behind when it stops (%s) %s", async (how, what) => {
  const server = spawn(process.execPath, ["mcp-server/index.ts", "--demo"], { env: { ...process.env, TMPDIR: folder, CHROME_PATH: await browser(what) }, stdio: ["pipe", "pipe", "ignore"] });
  const ended = new Promise<number | null>((resolve) => server.once("exit", resolve));
  const send = (message: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "screenshot", arguments: { id: "demo-hero" } } });
  await vi.waitFor(async () => expect(await asked("Target.closeTarget")).toHaveLength(1), { timeout: 8000, interval: 50 });
  expect(await left()).toHaveLength(1);
  if (how === "input ends") server.stdin.end();
  else server.kill(how === "SIGINT" ? "SIGINT" : "SIGTERM");
  if (how === "SIGTERM twice") setTimeout(() => server.kill("SIGTERM"), 30);
  expect(await ended).toBe({ "input ends": 0, SIGINT: 130, SIGTERM: 143, "SIGTERM twice": 143 }[how]);
  expect(await left()).toEqual([]);
});
