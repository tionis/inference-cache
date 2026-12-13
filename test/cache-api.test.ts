import { describe, test, expect, beforeEach } from "bun:test";
import { handleCacheLookup, handleCacheCheck, MAX_CHECK_KEYS } from "../src/cache-api";
import { cacheKey, putCached } from "../src/cache";
import { db } from "../src/db";
import { hashKey } from "../src/auth";
import { resetDb } from "./setup";

let keyId = 0;
beforeEach(() => {
  resetDb();
  keyId = Number(db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_c")]).lastInsertRowid);
});

const post = (handler: (r: Request) => Promise<Response>, body: object) =>
  handler(new Request("http://x", { method: "POST", headers: { Authorization: "Bearer emb_c" }, body: JSON.stringify(body) }));

function decode(b64: string): number[] {
  const buf = Buffer.from(b64, "base64");
  return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
}

describe("/v1/cache/lookup", () => {
  test("rejects non-string keys and bad encoding_format", async () => {
    expect((await post(handleCacheLookup, { keys: [1] })).status).toBe(400);
    expect((await post(handleCacheLookup, { keys: ["a"], encoding_format: "hex" })).status).toBe(400);
  });

  test("returns base64 vectors on request", async () => {
    const k = cacheKey("m", "a");
    putCached(k, "m", [0.5, -2], 1);
    const body = await (await post(handleCacheLookup, { keys: [k], encoding_format: "base64" })).json() as any;
    expect(decode(body.hits[k].embedding)).toEqual([0.5, -2]);
  });

  test("logs served vectors against the key as cache hits, per model", async () => {
    putCached("k1", "m1", [1], 1);
    putCached("k2", "m1", [2], 1);
    putCached("k3", "m2", [3], 1);
    await post(handleCacheLookup, { keys: ["k1", "k2", "k3", "missing"] });
    const rows = db.query("SELECT model, input_count, cache_hits, upstream_count, cost_usd FROM requests WHERE key_id = ? ORDER BY model").all(keyId);
    expect(rows).toEqual([
      { model: "m1", input_count: 2, cache_hits: 2, upstream_count: 0, cost_usd: 0 },
      { model: "m2", input_count: 1, cache_hits: 1, upstream_count: 0, cost_usd: 0 },
    ]);
  });

  test("logs nothing when everything misses", async () => {
    await post(handleCacheLookup, { keys: ["nope"] });
    expect(db.query("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 0 });
  });
});

describe("/v1/cache/check", () => {
  test("requires a valid API key", async () => {
    const res = await handleCacheCheck(new Request("http://x", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
  });

  test("splits keys into cached and missing, in request order, without counting hits", async () => {
    putCached("a", "m", [1], 1);
    putCached("c", "m", [3], 1);
    const res = await post(handleCacheCheck, { keys: ["c", "b", "a", "c"] });
    expect(await res.json()).toEqual({ cached: ["c", "a"], missing: ["b"] });
    expect(db.query("SELECT SUM(hit_count) AS n FROM cache_hits").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM requests").get()).toEqual({ n: 0 });
  });

  test("accepts up to MAX_CHECK_KEYS keys", async () => {
    const keys = Array.from({ length: MAX_CHECK_KEYS }, (_, i) => `k${i}`);
    putCached("k9999", "m", [1], 1);
    const body = await (await post(handleCacheCheck, { keys })).json() as any;
    expect(body.cached).toEqual(["k9999"]);
    expect(body.missing).toHaveLength(MAX_CHECK_KEYS - 1);
    expect((await post(handleCacheCheck, { keys: [...keys, "one-more"] })).status).toBe(400);
  });
});
