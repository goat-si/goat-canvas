import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";
import { tailwindTheme } from "../../src/core/theme.ts";

describe("Tailwind v4 token theme", () => {
  it("writes deterministic namespaced @theme CSS without injection", async () => {
    const theme = tailwindTheme({ brand: "#0b6b45", "spacing-gutter": "16px", "radius-card": "12px", "font-body": "Inter, sans-serif", ink: "$brand", bad: "</style><script>" });
    expect(theme).toBe("@theme {\n  --color-brand: #0b6b45;\n  --font-body: Inter, sans-serif;\n  --color-ink: var(--color-brand);\n  --radius-card: 12px;\n  --spacing-gutter: 16px;\n}");
    expect(theme).not.toContain("script");
    const css = await readFile(createRequire(import.meta.url).resolve("tailwindcss/index.css"), "utf8");
    const built = await compile(`${theme}\n@import 'tailwindcss';`, { loadStylesheet: async () => ({ path: "", base: "", content: css }) });
    expect(built.build(["bg-brand", "p-gutter", "rounded-card"])).toContain("--color-brand");
  });
});

it("keeps alias targets distinct after normalization and ignores dollars in a quoted family", () => {
  const css = tailwindTheme({ Ink: "#000", ink: "#fff", surface: "$ink", "font-logo": '"$ink"', "spacing-md": "8px", inset: "$spacing-md" });
  expect(css).toContain("--color-ink-2: #fff;");
  expect(css).toContain("--color-surface: var(--color-ink-2);");
  expect(css).toContain('--font-logo: "$ink";');
  expect(css).toContain("--spacing-inset: var(--spacing-md);");
});
