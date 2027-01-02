import type { ToolDefinition } from "../src/mcp/schemas.ts";

export const MAX_BUNDLE_BYTES: number;
export const MAX_MANIFEST_BUNDLE_BYTES: number;
export const MAX_MANIFEST_FILE_BYTES: number;

export function validateBundleHtml(html: string): string[];
export function validateManifest(
  manifest: unknown,
  expectedRuntimeTools?: readonly ToolDefinition[],
  pkgVersion?: string,
): void;
export function checkBundle(opts?: {
  distDir?: string;
  manifestPath?: string;
  packageJsonPath?: string;
}): { bundleSize: number; manifest: Record<string, unknown> };
