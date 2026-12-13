import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { db } from "../src/db";
import { putCached, getCachedMany } from "../src/cache";
import { maintenanceOptions, pruneRequests, evictCache, runMaintenance, vacuum, databaseSize } from "../src/maintenance";
import { handleAdmin } from "../src/admin";
import { resetDb } from "./setup";

const saved = { ...maintenanceOptions };
let keyId: number;

beforeEach(() => {
  resetDb();
  keyId = Number(db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES ('h', 'p', 'k')").lastInsertRowid);
});
afterEach(() => Object.assign(maintenanceOptions, saved));

function insertRequest(createdAt: string, cost = 0.01) {
  db.run(
    `INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd, created_at)
     VALUES (?, 'm', 1, 0, 1, 10, ?, ?)`,
    [keyId, cost, createdAt],
  );
}

const usage = () => db.query("SELECT day, requests, cost_usd FROM usage_daily ORDER BY day").all();
const count = (table: string) => db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;

describe("pruneRequests", () => {
  test("does nothing without REQUEST_RETENTION_DAYS", async () => {
    insertRequest("2020-01-01 00:00:00");
    expect(await pruneRequests()).toBe(0);
    expect(count("requests")).toBe(1);
  });

  test("deletes rows older than the retention period, in batches, keeping the daily totals", async () => {
    maintenanceOptions.requestRetentionDays = 30;
    maintenanceOptions.batch = 2;
    for (let i = 1; i <= 5; i++) insertRequest(`2020-01-0${i} 00:00:00`);
    db.run(`INSERT INTO requests (key_id, model, input_count, upstream_count, cost_usd) VALUES (?, 'm', 1, 1, 0.01)`, [keyId]);
    const before = usage();

    expect(await pruneRequests()).toBe(5);
    expect(count("requests")).toBe(1);
    expect(usage()).toEqual(before);
    expect(await pruneRequests()).toBe(0);
  });
});

describe("evictCache", () => {
  function setLastUse(key: string, at: string) {
    db.run("UPDATE cache_hits SET last_hit = ? WHERE cache_key = ?", [at, key]);
  }

  test("does nothing without CACHE_MAX_ENTRIES", async () => {
    putCached("a", "m", [1], 1);
    expect(await evictCache()).toBe(0);
  });

  test("evicts the least recently used entries above the limit and keeps the totals right", async () => {
    maintenanceOptions.cacheMaxEntries = 3;
    maintenanceOptions.cacheBatch = 1;
    for (const [i, k] of ["a", "b", "c", "d", "e"].entries()) {
      putCached(k, i % 2 ? "m1" : "m2", [i], 2);
      setLastUse(k, `2026-01-0${i + 1} 00:00:00`);
    }
    // "a" was stored first but used just now, so "b" and "c" are the least recently used.
    getCachedMany(["a"]);

    expect(await evictCache()).toBe(2);
    const left = db.query<{ cache_key: string }, []>("SELECT cache_key FROM embeddings_cache ORDER BY cache_key").all();
    expect(left.map(r => r.cache_key)).toEqual(["a", "d", "e"]);
    expect(count("cache_hits")).toBe(3);
    const stats = db.query("SELECT model, entries, tokens, hits FROM cache_stats ORDER BY model").all();
    expect(stats).toEqual([
      { model: "m1", entries: 1, tokens: 2, hits: 0 },
      { model: "m2", entries: 2, tokens: 4, hits: 1 },
    ]);
    expect(await evictCache()).toBe(0);
  });

  test("a newly stored entry counts as just used", async () => {
    maintenanceOptions.cacheMaxEntries = 1;
    putCached("old", "m", [1], 1);
    setLastUse("old", "2026-01-01 00:00:00");
    putCached("new", "m", [2], 1);
    expect(await evictCache()).toBe(1);
    expect(getCachedMany(["new"]).has("new")).toBe(true);
  });
});

describe("runMaintenance and vacuum", () => {
  test("runMaintenance reports both counts; overlapping calls share a run", async () => {
    maintenanceOptions.requestRetentionDays = 1;
    maintenanceOptions.cacheMaxEntries = 1;
    insertRequest("2020-01-01 00:00:00");
    putCached("a", "m", [1], 1);
    putCached("b", "m", [1], 1);
    const [one, two] = await Promise.all([runMaintenance(), runMaintenance()]);
    expect(one).toEqual({ requests_pruned: 1, cache_evicted: 1 });
    expect(two).toBe(one);
  });

  test("vacuum reports the size before and after", () => {
    const result = vacuum();
    expect(result.before_bytes).toBeGreaterThan(0);
    expect(result.after_bytes).toBeLessThanOrEqual(result.before_bytes);
    expect(databaseSize().free_bytes).toBe(0);
  });
});

describe("admin maintenance endpoints", () => {
  const admin = (method: string, path: string) =>
    handleAdmin(new Request(`http://x${path}`, { method, headers: { Authorization: "Bearer test-admin-key" } }), path);

  test("/admin/stats reports the database size and limits", async () => {
    maintenanceOptions.cacheMaxEntries = 1000;
    maintenanceOptions.requestRetentionDays = 0;
    const body = await (await admin("GET", "/admin/stats")).json() as any;
    expect(body.database.size_bytes).toBeGreaterThan(0);
    expect(body.database.free_bytes).toBeGreaterThanOrEqual(0);
    expect(body.database.cache_max_entries).toBe(1000);
    expect(body.database.request_retention_days).toBeNull();
  });

  test("POST /admin/maintenance and /admin/vacuum run them", async () => {
    maintenanceOptions.requestRetentionDays = 1;
    insertRequest("2020-01-01 00:00:00");
    expect(await (await admin("POST", "/admin/maintenance")).json()).toEqual({ requests_pruned: 1, cache_evicted: 0 });
    const v = await (await admin("POST", "/admin/vacuum")).json() as any;
    expect(typeof v.before_bytes).toBe("number");
    expect(typeof v.after_bytes).toBe("number");
  });
});
