import { describe, test, expect, beforeEach } from "bun:test";
import { cacheKey, getCached, putCached, getCachedMany, putCachedMany } from "../src/cache";
import { db } from "../src/db";
import { resetDb } from "./setup";

/** Values as they come back from float32 storage. */
const f32 = (v: number[]) => Array.from(Float32Array.from(v));

const v = (values: number[]) => Float32Array.from(values);

// ── cacheKey ──────────────────────────────────────────────────────────────────

describe("cacheKey", () => {
  test("produces a 64-char hex string", () => {
    const k = cacheKey("model", "input");
    expect(k).toHaveLength(64);
    expect(k).toMatch(/^[0-9a-f]+$/);
  });

  test("is deterministic", () => {
    expect(cacheKey("model", "hello")).toBe(cacheKey("model", "hello"));
  });

  test("differs when model changes", () => {
    expect(cacheKey("model-a", "hello")).not.toBe(cacheKey("model-b", "hello"));
  });

  test("differs when input changes", () => {
    expect(cacheKey("model", "hello")).not.toBe(cacheKey("model", "world"));
  });
});

// ── getCached / putCached ─────────────────────────────────────────────────────

describe("getCached / putCached", () => {
  beforeEach(resetDb);

  test("returns null for a key that has not been cached", () => {
    expect(getCached("nonexistent-key")).toBeNull();
  });

  test("stores and retrieves an embedding", () => {
    const key = cacheKey("openai/text-embedding-3-small", "hello world");
    putCached(key, "openai/text-embedding-3-small", [0.1, 0.2, 0.3], 4);
    const result = getCached(key);
    expect(result).not.toBeNull();
    expect(result!.embedding).toEqual(f32([0.1, 0.2, 0.3]));
    expect(result!.tokens).toBe(4);
  });

  test("preserves high-precision float values", () => {
    const embedding = [0.0023642, -0.00912345, 1.23456789];
    const key = cacheKey("model", "precision-test");
    putCached(key, "model", embedding, 3);
    const result = getCached(key);
    expect(result!.embedding[0]).toBeCloseTo(0.0023642, 6);
    expect(result!.embedding[1]).toBeCloseTo(-0.00912345, 6);
  });

  test("increments hit_count on each getCached call", () => {
    const key = cacheKey("model", "hit-count-test");
    putCached(key, "model", [1], 1);

    getCached(key);
    getCached(key);
    getCached(key);

    const row = db.query<{ hit_count: number }, [string]>(
      "SELECT hit_count FROM cache_hits WHERE cache_key = ?",
    ).get(key);
    expect(row!.hit_count).toBe(3);
  });

  test("putCached is idempotent — duplicate insert does not overwrite", () => {
    const key = cacheKey("model", "idempotent-test");
    putCached(key, "model", [1, 2, 3], 5);
    putCached(key, "model", [9, 9, 9], 99); // should be silently ignored

    const result = getCached(key);
    expect(result!.embedding).toEqual([1, 2, 3]);
    expect(result!.tokens).toBe(5);
  });

  test("stores the correct model on the cache entry", () => {
    const model = "openai/text-embedding-3-large";
    const key = cacheKey(model, "model-check");
    putCached(key, model, [0.5], 2);

    const row = db.query<{ model: string }, [string]>(
      "SELECT model FROM embeddings_cache WHERE cache_key = ?",
    ).get(key);
    expect(row!.model).toBe(model);
  });

  test("can store and retrieve large embeddings (1536 dims)", () => {
    const embedding = Array.from({ length: 1536 }, (_, i) => i * 0.001);
    const key = cacheKey("openai/text-embedding-3-small", "large-embedding");
    putCached(key, "openai/text-embedding-3-small", embedding, 10);
    const result = getCached(key);
    expect(result!.embedding).toHaveLength(1536);
    expect(result!.embedding[100]).toBeCloseTo(0.1, 4);
  });
});

// ── getCachedMany / putCachedMany ─────────────────────────────────────────────

describe("getCachedMany / putCachedMany", () => {
  beforeEach(resetDb);

  const hits = (key: string) =>
    db.query<{ hit_count: number; last_hit: string | null }, [string]>(
      "SELECT hit_count, last_hit FROM cache_hits WHERE cache_key = ?"
    ).get(key);

  test("returns hits only and records each hit", () => {
    putCachedMany([
      { key: "a", model: "m", vector: v([1]), tokens: 1 },
      { key: "b", model: "m", vector: v([2]), tokens: 2 },
    ]);
    const found = getCachedMany(["a", "missing", "b"]);
    expect([...found.keys()].sort()).toEqual(["a", "b"]);
    expect(found.get("b")).toEqual({ vector: v([2]), tokens: 2, model: "m" });
    expect(hits("a")!.hit_count).toBe(1);
    expect(hits("a")!.last_hit).not.toBeNull();
  });

  test("a key repeated n times counts n hits", () => {
    putCachedMany([
      { key: "a", model: "m", vector: v([1]), tokens: 1 },
      { key: "b", model: "m", vector: v([2]), tokens: 1 },
    ]);
    getCachedMany(["a", "b", "a", "a"]);
    expect(hits("a")!.hit_count).toBe(3);
    expect(hits("b")!.hit_count).toBe(1);
  });

  test("handles empty input", () => {
    expect(getCachedMany([]).size).toBe(0);
    putCachedMany([]);
  });

  test("handles more keys than one SQL chunk", () => {
    const entries = Array.from({ length: 1200 }, (_, i) => ({ key: `k${i}`, model: "m", vector: v([i]), tokens: 1 }));
    putCachedMany(entries);
    const found = getCachedMany([...entries.map(e => e.key), "missing"]);
    expect(found.size).toBe(1200);
    expect(Array.from(found.get("k1199")!.vector)).toEqual([1199]);
    const total = db.query<{ s: number }, []>("SELECT SUM(hit_count) AS s FROM cache_hits").get()!.s;
    expect(total).toBe(1200);
  });

  test("putCachedMany never overwrites an existing entry", () => {
    putCachedMany([{ key: "a", model: "m", vector: v([1]), tokens: 1 }]);
    putCachedMany([
      { key: "a", model: "m", vector: v([9]), tokens: 9 },
      { key: "b", model: "m", vector: v([2]), tokens: 2 },
    ]);
    expect(getCached("a")).toEqual({ embedding: [1], tokens: 1 });
    expect(getCached("b")).toEqual({ embedding: [2], tokens: 2 });
  });
});
