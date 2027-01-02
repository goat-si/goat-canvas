import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { checkBundle, validateBundleHtml } from "../scripts/check-bundle.mjs";

const execFileAsync = promisify(execFile);

async function runCheckBundleCli(args: string[] = []) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["scripts/check-bundle.mjs", ...args]);
    return { ok: true as const, stdout, stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false as const, stdout: err.stdout ?? "", stderr: err.stderr ?? err.message ?? "" };
  }
}

async function withTempBundle(
  html: string,
  opts: {
    extraFile?: string;
    manifestPatch?: (manifest: Record<string, any>) => void;
    pkgPatch?: (pkg: Record<string, any>) => void;
    viaCli?: boolean;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "goat-canvas-check-bundle-"));
  try {
    const distDir = join(dir, "dist");
    const manifestPath = join(dir, "goat-app.json");
    const pkgPath = join(dir, "package.json");
    await mkdir(distDir, { recursive: true });
    await writeFile(join(distDir, "index.html"), html, "utf8");
    if (opts.extraFile) {
      await writeFile(join(distDir, opts.extraFile), "extra", "utf8");
    }
    const manifest = JSON.parse(await readFile("goat-app.json", "utf8"));
    opts.manifestPatch?.(manifest);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const pkg = JSON.parse(await readFile("package.json", "utf8"));
    opts.pkgPatch?.(pkg);
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2), "utf8");

    if (opts.viaCli) {
      return await runCheckBundleCli(["--dist-dir", distDir, "--manifest", manifestPath, "--package", pkgPath]);
    }
    try {
      checkBundle({ distDir, manifestPath, packageJsonPath: pkgPath });
      return { ok: true as const, stdout: "", stderr: "" };
    } catch (error) {
      return { ok: false as const, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("scripts/check-bundle.mjs", () => {
  it("passes via CLI on the built repository bundle and rejects external assets via CLI", async () => {
    const repoResult = await runCheckBundleCli();
    expect(repoResult.ok, repoResult.stderr).toBe(true);
    expect(repoResult.stdout).toContain("Bundle OK:");
    expect(repoResult.stdout).toContain("manifest OK:");

    const cliReject = await withTempBundle(
      '<!doctype html><html><head><script src="https://cdn.example/app.js"></script></head></html>',
      { viaCli: true },
    );
    expect(cliReject.ok).toBe(false);
  }, 30_000);

  it("ignores external-looking literals inside inline <script> and CSS comments/strings", async () => {
    const htmlWithInlineJsLiterals = `<!doctype html>
<html>
  <head>
    <link rel="icon" href="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" />
    <style>
      /* url(https://comment-ignored.example/x.png) @import "ignored.css"; */
      .badge { content: "url(https://string-ignored.example/x.png) @import"; clip-path: url(#clip-1); background: url("data:image/png;base64,AAAA"); }
    </style>
  </head>
  <body>
    <a href="#section">Anchor</a>
    <img src="data:image/png;base64,AAAA" srcset="data:image/png;base64,AAAA 1x, data:image/png;base64,BBBB 2x" />
    <script type="module">
      const sample = '<img src="https://example.com/a.png"><link href="https://example.com/b.css">';
      const css = '@import "https://example.com/c.css"; background: url(https://example.com/d.png);';
      console.log(sample, css);
    </script>
  </body>
</html>`;
    const okResult = await withTempBundle(htmlWithInlineJsLiterals);
    expect(okResult.ok, okResult.stderr).toBe(true);
  });

  it("rejects external HTML src/href/srcset/base/meta-refresh, SVG URL presentation attrs, and CSS @import/url()/image-set()", () => {
    const badSamples = [
      '<!doctype html><html><head><script src="https://cdn.example/app.js"></script></head></html>',
      '<!doctype html><html><head><script src="./chunk.js"></script></head></html>',
      '<!doctype html><html><head><link rel="stylesheet" href="https://cdn.example/a.css"></head></html>',
      '<!doctype html><html><body><img src="https://cdn.example/a.png"></body></html>',
      '<!doctype html><html><body><img src="&#104;ttps://cdn.example/a.png"></body></html>',
      '<!doctype html><html><body><img srcset="data:image/png;base64,AA 1x, https://cdn.example/b.png 2x"></body></html>',
      '<!doctype html><html><body><img srcset="data:image/png;base64,AA, https://cdn.example/b.png 2x"></body></html>',
      '<!doctype html><html><body><svg><use href="https://cdn.example/sprite.svg#icon" /></svg></body></html>',
      ...[
        "fill",
        "stroke",
        "clip-path",
        "mask",
        "filter",
        "marker-start",
        "marker-mid",
        "marker-end",
        "cursor",
        "shape-outside",
        "offset-path",
      ].map((attr) => `<!doctype html><html><body><svg><rect ${attr}="url(https://cdn.example/x.svg#a)" /></svg></body></html>`),
      '<!doctype html><html><head><style>@import "https://cdn.example/font.css";</style></head></html>',
      '<!doctype html><html><head><style>@\\69mport url("https://cdn.example/font.css");</style></head></html>',
      '<!doctype html><html><head><style>.a { background: url(https://cdn.example/bg.png); }</style></head></html>',
      '<!doctype html><html><head><style>.a { background: \\75rl("https://cdn.example/bg.png"); }</style></head></html>',
      '<!doctype html><html><head><style>.a { background: image-set("https://cdn.example/bg.png" 1x); }</style></head></html>',
      '<!doctype html><html><body><div style="background-image: url(https://cdn.example/inline.png)"></div></body></html>',
      '<!doctype html><html><head><base href="https://cdn.example/"></head></html>',
      '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://cdn.example/"></head></html>',
      '<!doctype html><html><body><iframe src="data:text/html,<script>alert(1)</script>"></iframe></body></html>',
    ];

    for (const html of badSamples) {
      expect(validateBundleHtml(html).length, `expected rejection for: ${html}`).toBeGreaterThan(0);
    }
  });

  it("rejects extra files in dist/, oversized bundles, version mismatches, and manifest schema/tool drift", async () => {
    const extraFile = await withTempBundle("<!doctype html><html></html>", { extraFile: "chunk.js" });
    expect(extraFile.ok).toBe(false);

    const oversized = await withTempBundle(`<!doctype html><html><body>${"a".repeat(2 * 1024 * 1024 + 10)}</body></html>`);
    expect(oversized.ok).toBe(false);

    const versionMismatch = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.version = "9.9.9";
      },
    });
    expect(versionMismatch.ok).toBe(false);

    const toolDrift = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.mcp.tools = m.mcp.tools.slice(1);
      },
    });
    expect(toolDrift.ok).toBe(false);

    const dupSlots = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.ui.slots = ["right_dock", "right_dock"];
      },
    });
    expect(dupSlots.ok).toBe(false);

    const level1Sidecar = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.runtime.sidecar = { command: "node", args: [], idleTimeoutSecs: 60 };
      },
    });
    expect(level1Sidecar.ok).toBe(false);

    const arrayId = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.id = ["goat-canvas"];
      },
    });
    expect(arrayId.ok).toBe(false);

    const fractionalCap = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.runtime.bundleMaxBytes = 1048576.5;
      },
    });
    expect(fractionalCap.ok).toBe(false);

    const coordinatedNamespaceDrift = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.slug = "other_app";
        m.mcp.namespace = "app.other_app";
      },
    });
    expect(coordinatedNamespaceDrift.ok).toBe(false);

    const overlongName = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.name = "a".repeat(81);
      },
    });
    expect(overlongName.ok).toBe(false);

    const multilineName = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.name = "GOAT\nCanvas";
      },
    });
    expect(multilineName.ok).toBe(false);

    const overlongVersion = await withTempBundle("<!doctype html><html></html>", {
      manifestPatch: (m) => {
        m.version = `0.2.0-${"a".repeat(60)}`;
      },
      pkgPatch: (p) => {
        p.version = `0.2.0-${"a".repeat(60)}`;
      },
    });
    expect(overlongVersion.ok).toBe(false);
  });
});
