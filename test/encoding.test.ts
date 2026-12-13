import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { handleEmbeddings } from "../src/kinds/embeddings";
import { cacheKey, putCached, renderEmbedding, parseEncodingFormat } from "../src/cache";
import { handleCacheLookup } from "../src/cache-api";
import { db } from "../src/db";
import { generateKey, hashKey } from "../src/auth";
import { resetDb } from "./setup";

const MODEL = "openai/text-embedding-3-small";

function insertKey(): string {
  const raw = generateKey();
  db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey(raw)]);
  return raw;
}

function post(path: string, key: string, body: object) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function decodeBase64(s: string): number[] {
  const buf = Buffer.from(s, "base64");
  return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
}

const f32 = (v: number[]) => Array.from(Float32Array.from(v));

let savedFetch: typeof fetch;
beforeEach(() => { savedFetch = globalThis.fetch; resetDb(); });
afterEach(() => { globalThis.fetch = savedFetch; });

// ── helpers ───────────────────────────────────────────────────────────────────

describe("parseEncodingFormat / renderEmbedding", () => {
  test("defaults to float and rejects unknown formats", () => {
    expect(parseEncodingFormat(undefined)).toBe("float");
    expect(parseEncodingFormat(null)).toBe("float");
    expect(parseEncodingFormat("float")).toBe("float");
    expect(parseEncodingFormat("base64")).toBe("base64");
    expect(parseEncodingFormat("binary")).toBeNull();
    expect(parseEncodingFormat(1)).toBeNull();
  });

  test("float is a JSON array of the exact float32 values", () => {
    const vector = Float32Array.from([0.1, -2e-7, 3]);
    expect(renderEmbedding(vector, "float")).toBe(JSON.stringify(Array.from(vector)));
    expect(JSON.parse(renderEmbedding(vector, "float"))).toEqual(f32([0.1, -2e-7, 3]));
  });

  test("base64 is the little-endian float32 bytes", () => {
    const b64 = JSON.parse(renderEmbedding(Float32Array.from([0.5, -1.25, 3]), "base64"));
    expect(decodeBase64(b64)).toEqual([0.5, -1.25, 3]);
    expect(Buffer.from(b64, "base64")).toEqual(Buffer.from([0, 0, 0, 0x3f, 0, 0, 0xa0, 0xbf, 0, 0, 0x40, 0x40]));
  });
});

// ── /v1/embeddings ────────────────────────────────────────────────────────────

describe("/v1/embeddings encoding_format", () => {
  test("cached float response is the stored values, with a JSON content type", async () => {
    const key = insertKey();
    putCached(cacheKey(MODEL, "a"), MODEL, [0.1234567890123, -0.5], 2);
    const res = await handleEmbeddings(post("/v1/embeddings", key, { model: MODEL, input: "a", encoding_format: "float" }));
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json() as any;
    expect(body).toEqual({
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: f32([0.1234567890123, -0.5]) }],
      model: MODEL,
      usage: { prompt_tokens: 2, total_tokens: 2 },
    });
  });

  test("base64 works for cache hits and upstream misses, preserving order", async () => {
    const key = insertKey();
    putCached(cacheKey(MODEL, "hit"), MODEL, [0.1, 0.2], 1);
    globalThis.fetch = (async () => Response.json({
      data: [{ embedding: [0.3, 0.4], index: 0 }],
      usage: { total_tokens: 1, cost: 0 },
    })) as unknown as typeof fetch;

    const res = await handleEmbeddings(post("/v1/embeddings", key, {
      model: MODEL, input: ["miss", "hit"], encoding_format: "base64",
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.map((d: any) => d.index)).toEqual([0, 1]);
    expect(typeof body.data[0].embedding).toBe("string");
    expect(decodeBase64(body.data[0].embedding)).toEqual(f32([0.3, 0.4]));
    expect(decodeBase64(body.data[1].embedding)).toEqual(f32([0.1, 0.2]));

    // The miss was cached as the same float32 values it was served as
    const again = await handleEmbeddings(post("/v1/embeddings", key, { model: MODEL, input: "miss" }));
    expect(((await again.json()) as any).data[0].embedding).toEqual(f32([0.3, 0.4]));
  });

  test("rejects an unknown encoding_format", async () => {
    const key = insertKey();
    const res = await handleEmbeddings(post("/v1/embeddings", key, { model: MODEL, input: "a", encoding_format: "binary" }));
    expect(res.status).toBe(400);
  });

  test("model names are JSON-escaped in the hand-built response", async () => {
    const key = insertKey();
    const model = 'weird"model\\name';
    putCached(cacheKey(model, "a"), model, [1], 1);
    const res = await handleEmbeddings(post("/v1/embeddings", key, { model, input: "a" }));
    expect(((await res.json()) as any).model).toBe(model);
  });
});

// ── /v1/cache/lookup ──────────────────────────────────────────────────────────

describe("/v1/cache/lookup", () => {
  const lookup = (key: string, body: object) => handleCacheLookup(post("/v1/cache/lookup", key, body));

  test("requires a valid API key", async () => {
    expect((await lookup("emb_nope", { keys: ["x"] })).status).toBe(401);
  });

  test("validates keys", async () => {
    const key = insertKey();
    expect((await lookup(key, { keys: [] })).status).toBe(400);
    expect((await lookup(key, { keys: Array(1000).fill("k") })).status).toBe(400);
  });

  test("returns hits and misses, counting each hit", async () => {
    const key = insertKey();
    const k1 = cacheKey(MODEL, "one");
    putCached(k1, MODEL, [0.25, -1e-8], 1);

    const res = await lookup(key, { keys: [k1, "missing", k1] });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      hits: { [k1]: { object: "embedding", embedding: f32([0.25, -1e-8]) } },
      misses: ["missing"],
    });
    const { hit_count } = db.query<{ hit_count: number }, [string]>(
      "SELECT hit_count FROM cache_hits WHERE cache_key = ?"
    ).get(k1)!;
    expect(hit_count).toBe(2);
  });
});
