// Cached JSON results of OpenRouter's alpha APIs (decisions, extractions): storage
// in results_cache, and the helpers their cache keys are built from.
import { createHash } from "crypto";
import { inflateSync, brotliDecompressSync } from "zlib";
import { db } from "./db";
import { recordHits, markStored } from "./cache";

export type CachedResult<T> = {
  result: T;
  /** Input tokens attributed to this entry. */
  tokens: number;
  /** The dated model that answered, and its provider, as OpenRouter reported them. */
  snapshot: string | null;
  provider: string | null;
};

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** JSON with object keys sorted at every level, so equal values serialize equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Request fields that steer routing or tracing but not the result: forwarded, not keyed. */
export const ROUTING_FIELDS = new Set(["provider", "session_id", "trace", "user"]);

/** How a request's Cache-Control header and model let it use the cache. */
export function cachePolicy(req: Request, model: string): { lookup: boolean; store: boolean } {
  // Aliases such as ~typesafe/jev-latest move to new models, so their results are not
  // cached. no-cache asks for a fresh result (which is then cached); no-store also
  // leaves the cache as it was.
  const cacheControl = req.headers.get("cache-control") ?? "";
  const store = !model.startsWith("~") && !/\bno-store\b/i.test(cacheControl);
  return { store, lookup: store && !/\bno-cache\b/i.test(cacheControl) };
}

/** Cached results for `keys`; records the hits. A key listed n times counts n hits. */
export function getResults<T>(keys: string[]): Map<string, CachedResult<T>> {
  const found = new Map<string, CachedResult<T>>();
  const occurrences = new Map<string, number>();
  for (const k of keys) occurrences.set(k, (occurrences.get(k) ?? 0) + 1);
  const unique = [...occurrences.keys()];
  db.transaction(() => {
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = db.query<{ cache_key: string; result: string; tokens: number; snapshot: string | null; provider: string | null }, string[]>(
        `SELECT cache_key, result, tokens, snapshot, provider FROM results_cache
         WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`
      ).all(...chunk);
      for (const r of rows) {
        found.set(r.cache_key, { result: JSON.parse(r.result), tokens: r.tokens, snapshot: r.snapshot, provider: r.provider });
      }
    }
    recordHits([...found.keys()].map(k => [k, occurrences.get(k)!]));
  })();
  return found;
}

/**
 * Store results. Keys already cached are left as they are, unless `replace` is set (a
 * refresh asked for with Cache-Control: no-cache), which overwrites them.
 */
export function storeResults<T>(
  kind: string, model: string, entries: [string, CachedResult<T>][], { replace = false } = {},
): void {
  const insert = db.query(
    `INSERT INTO results_cache (cache_key, kind, model, snapshot, provider, result, tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cache_key) DO ${replace
      ? "UPDATE SET snapshot = excluded.snapshot, provider = excluded.provider, result = excluded.result, tokens = excluded.tokens"
      : "NOTHING"}`
  );
  db.transaction(() => {
    for (const [k, c] of entries) {
      if (insert.run(k, kind, model, c.snapshot, c.provider, JSON.stringify(c.result), c.tokens).changes > 0) markStored(k);
    }
  })();
}

/**
 * Input tokens to budget for a request's assets (images, documents). One image cost
 * Jev about 300 tokens in a live test; documents can run longer, so each counts 1,000.
 */
export function assetTokens(assets: unknown): number {
  return isObject(assets) ? Object.keys(assets).length * 1000 : 0;
}

/**
 * A request's JSON body, decompressed if it came with Content-Encoding (TypeSafe's SDK
 * sends bodies of 1 KiB or more as zstd). A multipart body, the SDK's form for image
 * assets, becomes the JSON OpenRouter takes. An error message for the client otherwise.
 */
export async function readJsonBody(req: Request): Promise<{ body: unknown } | { error: string; status: number }> {
  const encoding = (req.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  let bytes: Uint8Array = new Uint8Array(await req.arrayBuffer());
  try {
    if (encoding === "zstd") bytes = Bun.zstdDecompressSync(bytes);
    else if (encoding === "gzip") bytes = Bun.gunzipSync(new Uint8Array(bytes));
    else if (encoding === "deflate") bytes = new Uint8Array(inflateSync(bytes));
    else if (encoding === "br") bytes = new Uint8Array(brotliDecompressSync(bytes));
    else if (encoding !== "identity") return { status: 415, error: `Content-Encoding ${encoding} is not supported` };
  } catch {
    return { status: 400, error: `The body is not valid ${encoding} data` };
  }
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.toLowerCase().startsWith("multipart/form-data")) return readMultipart(bytes, contentType);
  try {
    return { body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { status: 400, error: "Invalid JSON body" };
  }
}

/**
 * `body` as the cache sees it: each asset renamed after its content, in `assets` and in
 * every string that refers to it. Asset names are the client's labels, and TypeSafe's SDK
 * makes up a random one (<image:3fa9…>) for every image object, so the same picture sent
 * twice would otherwise never hit the cache. Only the key uses this; requests go upstream
 * with the client's names.
 */
export function keyedByContent<T extends Record<string, unknown>>(body: T): T {
  const assets = body.assets;
  if (!isObject(assets) || Object.keys(assets).length === 0) return body;
  const renamed = new Map<string, string>();
  for (const [alias, asset] of Object.entries(assets)) renamed.set(alias, `<asset:${sha256(canonicalJson(asset)).slice(0, 24)}>`);
  // Longest first, so a name that contains another is replaced whole.
  const aliases = [...renamed.keys()].filter(a => a.length > 0).sort((a, b) => b.length - a.length);
  const rename = (v: unknown): unknown => {
    if (typeof v === "string") return aliases.reduce((s, a) => s.split(a).join(renamed.get(a)!), v);
    if (Array.isArray(v)) return v.map(rename);
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rename(x)]));
    return v;
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    out[k] = k === "assets"
      ? Object.fromEntries(Object.entries(assets).map(([alias, asset]) => [renamed.get(alias)!, asset]))
      : rename(v);
  }
  return out as T;
}

/** The image formats OpenRouter's assets take, by the content type of a multipart file part. */
const IMAGE_FORMATS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/jpg": "jpeg" };

/**
 * TypeSafe's multipart form: a `request` part with the JSON payload, whose assets name the
 * file parts that hold their bytes ({"type": "image", "part": "asset-0"}). Each such asset
 * is inlined as OpenRouter's {"type": "image", "format", "data_base64"}.
 */
async function readMultipart(bytes: Uint8Array, contentType: string): Promise<{ body: unknown } | { error: string; status: number }> {
  let form: Awaited<ReturnType<Response["formData"]>>;
  try {
    form = await new Response(bytes, { headers: { "Content-Type": contentType } }).formData();
  } catch {
    return { status: 400, error: "Invalid multipart body" };
  }
  const request = form.get("request");
  const text = typeof request === "string" ? request : request ? await request.text() : undefined;
  if (text === undefined) return { status: 400, error: "A multipart body needs a `request` part with the JSON payload" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { status: 400, error: "The `request` part is not valid JSON" };
  }
  if (!isObject(body) || !isObject(body.assets)) return { body };
  const assets: Record<string, unknown> = {};
  for (const [alias, asset] of Object.entries(body.assets)) {
    if (!isObject(asset) || typeof asset.part !== "string") { assets[alias] = asset; continue; }
    const file = form.get(asset.part);
    if (!file || typeof file === "string") return { status: 400, error: `Asset ${JSON.stringify(alias)} names part ${JSON.stringify(asset.part)}, which holds no file` };
    const format = IMAGE_FORMATS[file.type.split(";")[0]!.trim().toLowerCase()];
    if (!format) return { status: 400, error: `Asset ${JSON.stringify(alias)} is ${file.type || "of no type"}; images must be PNG or JPEG` };
    const { part: _part, ...rest } = asset;
    assets[alias] = { ...rest, format, data_base64: Buffer.from(await file.arrayBuffer()).toString("base64") };
  }
  return { body: { ...body, assets } };
}

/** An id for a response no single upstream call produced. */
export function cacheId(prefix: string): string {
  return `${prefix}-${Math.floor(Date.now() / 1000)}-${crypto.randomUUID().slice(0, 8)}`;
}
