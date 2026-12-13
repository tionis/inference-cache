import { db } from "./db";
import { createHash } from "crypto";

export function cacheKey(model: string, input: string): string {
  return createHash("sha256").update(model + "\x00" + input).digest("hex");
}

/**
 * The model part of a text cache key. Requests without `dimensions` keep the plain
 * model ID (so existing keys stay valid); with it, `<model>#dimensions=<n>`.
 */
export function keyModel(model: string, dimensions?: number): string {
  return dimensions === undefined ? model : `${model}#dimensions=${dimensions}`;
}

/** Bare OpenAI model names that OpenRouter serves under the `openai/` prefix. */
const MODEL_ALIASES: Record<string, string> = {
  "text-embedding-ada-002": "openai/text-embedding-ada-002",
  "text-embedding-3-small": "openai/text-embedding-3-small",
  "text-embedding-3-large": "openai/text-embedding-3-large",
};

/** The canonical model ID used upstream and in cache keys. */
export function canonicalModel(model: string): string {
  return MODEL_ALIASES[model] ?? model;
}

// Vectors are stored as little-endian float32 BLOBs: 4 bytes per dimension, about
// a fifth of their JSON text, and already the wire format of base64 responses.
export type CachedEmbedding = { vector: Float32Array; tokens: number; model: string };

// Float32Array uses the platform's byte order; the stored and base64 forms are little-endian.
if (new Uint8Array(new Float32Array([1]).buffer)[3] !== 0x3f) {
  throw new Error("inference-cache needs a little-endian platform");
}

/** The stored form of a vector. */
export function toBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** A stored BLOB as a vector (copied, so it is 4-byte aligned whatever SQLite returned). */
export function fromBlob(blob: Uint8Array): Float32Array {
  if (blob.byteLength % 4 !== 0) throw new Error(`stored vector has ${blob.byteLength} bytes, not a multiple of 4`);
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

/** A vector as a JSON array: each float32 value printed exactly, as OpenAI does. */
export function vectorJson(vector: Float32Array): string {
  return JSON.stringify(Array.from(vector));
}

export const JSON_HEADERS = { "Content-Type": "application/json;charset=utf-8" };

export type EncodingFormat = "float" | "base64";

/** OpenAI-compatible encoding_format: undefined/null mean "float"; anything else unknown is null. */
export function parseEncodingFormat(value: unknown): EncodingFormat | null {
  if (value === undefined || value === null || value === "float") return "float";
  if (value === "base64") return "base64";
  return null;
}

/** Render a vector as a JSON value: an array for "float", a quoted base64 string of its bytes for "base64". */
export function renderEmbedding(vector: Float32Array, format: EncodingFormat): string {
  if (format === "float") return vectorJson(vector);
  return '"' + Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString("base64") + '"';
}

// Keeps each IN (...) list well under SQLite's bound-parameter limit.
const CHUNK = 500;

/**
 * Look up many cache keys at once and record the hits, in one transaction.
 * A key listed n times counts as n hits, as if it were looked up n times.
 */
export function getCachedMany(keys: string[]): Map<string, CachedEmbedding> {
  const found = new Map<string, CachedEmbedding>();
  const occurrences = new Map<string, number>();
  for (const k of keys) occurrences.set(k, (occurrences.get(k) ?? 0) + 1);
  const unique = [...occurrences.keys()];
  if (unique.length === 0) return found;

  db.transaction(() => {
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = db.query<{ cache_key: string; embedding: Uint8Array; tokens: number; model: string }, string[]>(
        `SELECT cache_key, embedding, tokens, model FROM embeddings_cache
         WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`
      ).all(...chunk);
      for (const r of rows) found.set(r.cache_key, { vector: fromBlob(r.embedding), tokens: r.tokens, model: r.model });
    }

    recordHits([...found.keys()].map(k => [k, occurrences.get(k)!]));
  })();

  return found;
}

/**
 * Count hits on cached entries of any cache table and mark them used now: `hits`
 * pairs each key with how many times it was served. Run it in the transaction
 * that read the entries.
 */
export function recordHits(hits: [key: string, count: number][]): void {
  for (let i = 0; i < hits.length; i += CHUNK) {
    const chunk = hits.slice(i, i + CHUNK);
    db.run(
      `INSERT INTO cache_hits (cache_key, hit_count, last_hit)
       VALUES ${chunk.map(() => "(?, ?, datetime('now'))").join(", ")}
       ON CONFLICT(cache_key) DO UPDATE SET
         hit_count = hit_count + excluded.hit_count,
         last_hit  = excluded.last_hit`,
      chunk.flat(),
    );
  }
}

/**
 * Give a newly stored entry its cache_hits row (no hits yet), whose last_hit is the
 * entry's last use: storing counts as a use, so CACHE_MAX_ENTRIES evicts entries
 * nobody has used for longest, not the newest.
 */
export function markStored(key: string): void {
  db.query(
    `INSERT INTO cache_hits (cache_key, hit_count, last_hit) VALUES (?, 0, datetime('now'))
     ON CONFLICT(cache_key) DO NOTHING`
  ).run(key);
}

/** Single-key lookup returning the vector as plain numbers; records the hit. */
export function getCached(key: string): { embedding: number[]; tokens: number } | null {
  const hit = getCachedMany([key]).get(key);
  return hit ? { embedding: Array.from(hit.vector), tokens: hit.tokens } : null;
}

/** `kind` is "embeddings" unless given. */
export type CacheEntry = { key: string; model: string; vector: Float32Array; tokens: number; kind?: string };

/** Insert many entries in one transaction; existing keys are left untouched. Marks new ones stored. */
export function putCachedMany(entries: CacheEntry[]): void {
  const insert = db.prepare(
    `INSERT INTO embeddings_cache (cache_key, model, kind, embedding, tokens)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(cache_key) DO NOTHING`
  );
  db.transaction(() => {
    for (const e of entries) {
      if (insert.run(e.key, e.model, e.kind ?? "embeddings", toBlob(e.vector), e.tokens).changes > 0) markStored(e.key);
    }
  })();
}

export function putCached(key: string, model: string, embedding: number[], tokens: number): void {
  putCachedMany([{ key, model, vector: Float32Array.from(embedding), tokens }]);
}

/** Which of `keys` are cached, without reading vectors or counting hits. */
export function existingKeys(keys: string[]): Set<string> {
  const unique = [...new Set(keys)];
  const found = new Set<string>();
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const rows = db.query<{ cache_key: string }, string[]>(
      `SELECT cache_key FROM embeddings_cache WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`
    ).all(...chunk);
    for (const r of rows) found.add(r.cache_key);
  }
  return found;
}
