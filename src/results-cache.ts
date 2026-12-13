// Cached JSON results of OpenRouter's alpha APIs (decisions, extractions): storage
// in results_cache, and the helpers their cache keys are built from.
import { createHash } from "crypto";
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

/** An id for a response no single upstream call produced. */
export function cacheId(prefix: string): string {
  return `${prefix}-${Math.floor(Date.now() / 1000)}-${crypto.randomUUID().slice(0, 8)}`;
}
