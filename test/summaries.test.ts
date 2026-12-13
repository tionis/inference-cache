import { describe, test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { db, migrate } from "../src/db";
import { handleAdmin } from "../src/admin";
import { getCachedMany, putCachedMany } from "../src/cache";
import { checkBudget } from "../src/auth";
import { resetDb } from "./setup";

const v = (values: number[]) => Float32Array.from(values);

const admin = (method: string, path: string, body?: object) =>
  handleAdmin(new Request("http://x" + path, {
    method, headers: { Authorization: "Bearer test-admin-key" }, body: body && JSON.stringify(body),
  }), new URL("http://x" + path).pathname);

/** The summaries recomputed from scratch, for comparison with the trigger-maintained ones. */
function recount(d: Database) {
  return {
    usage: d.query(`
      SELECT key_id, model, date(created_at) AS day, COUNT(*) AS requests, SUM(input_count) AS inputs,
             SUM(cache_hits) AS cache_hits, SUM(upstream_count) AS upstream_count,
             SUM(upstream_tokens) AS upstream_tokens, ROUND(SUM(cost_usd), 9) AS cost_usd
      FROM requests GROUP BY key_id, model, day ORDER BY key_id, model, day`).all(),
    cache: d.query(`
      SELECT c.model, COUNT(*) AS entries, SUM(c.tokens) AS tokens, COALESCE(SUM(h.hit_count), 0) AS hits
      FROM embeddings_cache c LEFT JOIN cache_hits h USING (cache_key) GROUP BY c.model ORDER BY c.model`).all(),
  };
}
function summaries(d: Database) {
  return {
    usage: d.query(`
      SELECT key_id, model, day, requests, inputs, cache_hits, upstream_count, upstream_tokens,
             ROUND(cost_usd, 9) AS cost_usd
      FROM usage_daily ORDER BY key_id, model, day`).all(),
    cache: d.query("SELECT model, entries, tokens, hits FROM cache_stats ORDER BY model").all(),
  };
}

function addKey(name: string): number {
  return Number(db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', ?)", ["h" + name, name]).lastInsertRowid);
}
function logRequest(keyId: number, model: string, day: string, cost: number) {
  db.run(`INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd, created_at)
          VALUES (?, ?, 3, 1, 2, 10, ?, ?)`, [keyId, model, cost, day + " 12:00:00"]);
}

describe("running totals", () => {
  beforeEach(resetDb);

  test("stay equal to a full recount through requests, hits and deletions", async () => {
    const a = addKey("a"), b = addKey("b");
    logRequest(a, "m1", "2026-01-01", 0.01);
    logRequest(a, "m1", "2026-01-01", 0.02);
    logRequest(a, "m2", "2026-01-02", 0.03);
    logRequest(b, "m1", "2026-01-02", 0.04);

    putCachedMany([
      { key: "k1", model: "m1", vector: v([1]), tokens: 2 },
      { key: "k2", model: "m1", vector: v([2]), tokens: 3 },
      { key: "k3", model: "m2", vector: v([3]), tokens: 4 },
    ]);
    putCachedMany([{ key: "k1", model: "m1", vector: v([1]), tokens: 2 }]); // duplicate: ignored
    getCachedMany(["k1", "k1", "k2", "k3", "missing"]);
    getCachedMany(["k1"]);
    expect(summaries(db)).toEqual(recount(db));
    expect(summaries(db).cache).toContainEqual({ model: "m1", entries: 2, tokens: 5, hits: 4 });

    await admin("POST", "/admin/cache/delete", { keys: ["k2"] });
    expect(summaries(db)).toEqual(recount(db));
    await admin("DELETE", "/admin/cache?model=m2");
    expect(summaries(db)).toEqual(recount(db));
    await admin("DELETE", `/admin/tokens/${b}`);
    expect(summaries(db)).toEqual(recount(db));
    await admin("DELETE", "/admin/cache");
    expect(summaries(db)).toEqual({ usage: recount(db).usage, cache: [] });
  });

  test("budget checks and admin stats read the totals", async () => {
    const a = addKey("a");
    logRequest(a, "m1", "2026-01-01", 0.25);
    logRequest(a, "m1", "2026-01-03", 0.5);
    expect(checkBudget(a, 1)).toEqual({ ok: true, spent: 0.75, reserved: 0 });
    expect(checkBudget(a, 0.75).ok).toBe(false);

    const tokens = await (await admin("GET", "/admin/tokens")).json() as any[];
    expect(tokens[0]).toMatchObject({ total_requests: 2, total_inputs: 6, total_cost_usd: 0.75, last_request: "2026-01-03 12:00:00" });
    const detail = await (await admin("GET", `/admin/tokens/${a}`)).json() as any;
    expect(detail.stats).toMatchObject({ total_requests: 2, first_request: "2026-01-01 12:00:00", last_request: "2026-01-03 12:00:00" });
    expect(detail.daily.map((d: any) => [d.date, d.cost_usd])).toEqual([["2026-01-03", 0.5], ["2026-01-01", 0.25]]);
    const stats = await (await admin("GET", "/admin/stats")).json() as any;
    expect(stats.global.daily.map((d: any) => d.date)).toEqual(["2026-01-03", "2026-01-01"]);
    expect(stats.upstream_configured).toBe(true);
    expect(Array.isArray(stats.runners)).toBe(true);
  });

  test("are backfilled from an existing database", () => {
    const old = new Database(":memory:");
    old.run(`CREATE TABLE api_keys (id INTEGER PRIMARY KEY, key_hash TEXT, key_prefix TEXT, name TEXT,
             enabled INTEGER DEFAULT 1, budget_usd REAL, created_at TEXT)`);
    old.run(`CREATE TABLE requests (id INTEGER PRIMARY KEY, key_id INTEGER, model TEXT, input_count INTEGER,
             cache_hits INTEGER, upstream_count INTEGER, upstream_tokens INTEGER, cost_usd REAL, created_at TEXT)`);
    old.run(`CREATE TABLE embeddings_cache (cache_key TEXT PRIMARY KEY, model TEXT, embedding BLOB, tokens INTEGER,
             hit_count INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-01-01', last_hit TEXT)`);
    old.run("INSERT INTO api_keys (id, key_hash, key_prefix, name) VALUES (1, 'h', 'p', 'k')");
    old.run(`INSERT INTO requests VALUES (1, 1, 'm', 3, 1, 2, 10, 0.5, '2026-01-01 10:00:00'),
                                         (2, 1, 'm', 1, 1, 0, 0, 0, '2026-01-01 11:00:00'),
                                         (3, 1, 'm', 2, 0, 2, 5, 0.25, '2026-01-02 09:00:00')`);
    old.run(`INSERT INTO embeddings_cache (cache_key, model, embedding, tokens, hit_count) VALUES
             ('x', 'm', '[1]', 4, 3), ('y', 'm', '[2]', 1, 0), ('z', 'c', '[3]', 0, 1)`);

    migrate(old);
    migrate(old); // idempotent
    expect(summaries(old)).toEqual(recount(old));
    expect(summaries(old).usage).toHaveLength(2);

    // ...and kept up to date afterwards.
    old.run("INSERT INTO requests VALUES (4, 1, 'm', 1, 0, 1, 2, 0.1, '2026-01-02 10:00:00')");
    old.run("INSERT INTO embeddings_cache (cache_key, model, embedding, tokens) VALUES ('w', 'c', '[4]', 2)");
    expect(summaries(old)).toEqual(recount(old));
  });
});
