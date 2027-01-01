import { withTimeout } from "./conflictCopies.ts";
import { type CanvasStorage, errorCode } from "./types.ts";

export const ASSET_PREFIX = "canvas/asset/";
export const ASSET_REF_PREFIX = "goat-asset://sha256/";
/** Maximum UTF-8 bytes per stored asset chunk (<= 180 KiB, safely below GOAT's 256 KiB KV ceiling). */
export const ASSET_CHUNK_BYTES = 180 * 1024;
/** Raster data URLs at or above this size are externalized to content-addressed chunks on save. */
export const ASSET_INLINE_LIMIT = 32 * 1024;

const EMBEDDED_RASTER_RE = /data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/]+=*/gi;
const ASSET_REF_RE = /goat-asset:\/\/sha256\/([0-9a-f]{64})\?chunks=(\d+)/g;
const MAX_CHUNKS = 256;

export interface ChunkedAsset {
  readonly hash: string;
  readonly ref: string;
  readonly dataUrl: string;
  readonly chunks: readonly string[];
}

export const assetChunkKey = (hash: string, index: number): string => `${ASSET_PREFIX}${hash}/${index}`;

// FIPS 180-4 SHA-256 constants (synchronous pure TS so it works in origin="null" sandboxes where crypto.subtle is unavailable).
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Computes a lowercase 64-hex-character SHA-256 digest of UTF-8 `text`. */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/**
 * Extracts large embedded raster data URLs from a serialized frame JSON into
 * content-addressed chunks (`canvas/asset/<sha256>/<chunk>`, <= `chunkBytes` each).
 */
export function extractFrameAssets(
  serializedFrame: string,
  options: { readonly chunkBytes?: number; readonly inlineLimit?: number } = {},
): { readonly frameJson: string; readonly assets: readonly ChunkedAsset[] } {
  const chunkBytes = Math.max(1024, Math.min(ASSET_CHUNK_BYTES, options.chunkBytes ?? ASSET_CHUNK_BYTES));
  const inlineLimit = Math.max(0, options.inlineLimit ?? ASSET_INLINE_LIMIT);
  if (!serializedFrame.includes("data:image/")) return { frameJson: serializedFrame, assets: [] };

  const byHash = new Map<string, ChunkedAsset>();
  const frameJson = serializedFrame.replace(EMBEDDED_RASTER_RE, (dataUrl) => {
    if (dataUrl.length < inlineLimit) return dataUrl;
    const hash = sha256Hex(dataUrl);
    let asset = byHash.get(hash);
    if (!asset) {
      const chunks: string[] = [];
      for (let i = 0; i < dataUrl.length; i += chunkBytes) {
        chunks.push(dataUrl.slice(i, i + chunkBytes));
      }
      const ref = `${ASSET_REF_PREFIX}${hash}?chunks=${chunks.length}`;
      asset = { hash, ref, dataUrl, chunks };
      byHash.set(hash, asset);
    }
    return asset.ref;
  });
  return { frameJson, assets: [...byHash.values()] };
}

/** Stores content-addressed asset chunks once per SHA-256 hash before the referencing frame is written. */
export async function storeFrameAssets(
  storage: CanvasStorage,
  assets: readonly ChunkedAsset[],
  write: (key: string, value: string, expectedRev: number | undefined) => Promise<number>,
  stored: Set<string>,
  cache?: Map<string, string>,
): Promise<void> {
  for (const asset of assets) {
    cache?.set(asset.hash, asset.dataUrl);
    if (stored.has(asset.hash)) continue;
    // If both first and last chunks already exist with exact content, skip rewriting immutable chunks.
    const firstKey = assetChunkKey(asset.hash, 0);
    const lastIdx = asset.chunks.length - 1;
    const lastKey = assetChunkKey(asset.hash, lastIdx);
    const existingFirst = await withTimeout(storage.getWithRev(firstKey));
    const existingLast = lastIdx === 0 ? existingFirst : await withTimeout(storage.getWithRev(lastKey));
    if (existingFirst?.value === asset.chunks[0] && existingLast?.value === asset.chunks[lastIdx]) {
      stored.add(asset.hash);
      continue;
    }
    for (let i = 0; i < asset.chunks.length; i += 1) {
      const key = assetChunkKey(asset.hash, i);
      try {
        await write(key, asset.chunks[i]!, undefined);
      } catch (error) {
        // Immutable content-addressed chunk: a concurrent write of the exact same hash is idempotent.
        if (errorCode(error) !== "conflict") throw error;
      }
    }
    stored.add(asset.hash);
  }
}

/** Hydrates `goat-asset://sha256/<hash>?chunks=<n>` references back to verified raster data URLs before parsing. */
export async function hydrateFrameAssets(
  storage: CanvasStorage,
  rawFrameJson: string,
  cache: Map<string, string> = new Map(),
): Promise<string | null> {
  if (!rawFrameJson.includes(ASSET_REF_PREFIX)) return rawFrameJson;
  const refs = new Map<string, { readonly hash: string; readonly count: number }>();
  for (const match of rawFrameJson.matchAll(ASSET_REF_RE)) {
    const [ref, hash, rawCount] = match;
    const count = Number(rawCount);
    if (!hash || !Number.isInteger(count) || count < 1 || count > MAX_CHUNKS) return null;
    refs.set(ref, { hash, count });
  }
  if (refs.size === 0) return rawFrameJson;

  const resolved = new Map<string, string>();
  for (const [ref, { hash, count }] of refs) {
    let dataUrl = cache.get(hash);
    if (dataUrl === undefined) {
      const parts = await Promise.all(
        Array.from({ length: count }, (_, index) => withTimeout(storage.getWithRev(assetChunkKey(hash, index)))),
      );
      if (parts.some((part) => !part)) return null;
      const joined = parts.map((part) => part!.value).join("");
      if (sha256Hex(joined) !== hash) return null;
      dataUrl = joined;
      cache.set(hash, dataUrl);
    }
    resolved.set(ref, dataUrl);
  }
  return rawFrameJson.replace(ASSET_REF_RE, (ref) => resolved.get(ref) ?? ref);
}
