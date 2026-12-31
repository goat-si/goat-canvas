import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/**
 * Folds the built script and style into index.html. A GOAT app frame runs under
 * `script-src 'unsafe-inline'` without `'self'`, so a separate asset file would be blocked there.
 */
function singleFile(): Plugin {
  return {
    name: "goat-canvas-single-file",
    enforce: "post",
    apply: "build",
    generateBundle(_options, bundle) {
      const page = bundle["index.html"];
      if (!page || page.type !== "asset") throw new Error("index.html is missing from the bundle");
      let html = String(page.source);
      for (const [name, item] of Object.entries(bundle)) {
        if (item.type === "chunk") {
          const code = item.code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "\\x3C!--");
          const tag = new RegExp(`<script[^>]*src="[^"]*${escapeRegExp(name)}"[^>]*></script>`);
          if (!tag.test(html)) throw new Error(`${name} is not referenced by index.html`);
          html = html.replace(tag, "").replace("</body>", () => `<script type="module">${code}</script>\n</body>`);
          delete bundle[name];
        } else if (name.endsWith(".css")) {
          const tag = new RegExp(`<link[^>]*href="[^"]*${escapeRegExp(name)}"[^>]*>`);
          if (!tag.test(html)) throw new Error(`${name} is not referenced by index.html`);
          html = html.replace(tag, () => `<style>${String(item.source)}</style>`);
          delete bundle[name];
        } else if (name !== "index.html") {
          throw new Error(`${name} would be a separate file. Import it so that it is inlined.`);
        }
      }
      page.source = html;
    },
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export default defineConfig({
  base: "./",
  plugins: [react(), singleFile()],
  build: { target: "es2022", modulePreload: false, assetsInlineLimit: 1_000_000, cssCodeSplit: false },
  test: { include: ["tests/**/*.test.ts"], environment: "node" },
});
