import { describe, test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { db, migrate } from "../src/db";
import { hashKey, lookupApiKey } from "../src/auth";
import { handleAdmin } from "../src/admin";
import {
  parseManagedKeys, loadManagedKeysFile, reconcileManagedKeys, ManagedKeysError,
} from "../src/managed-keys";
import { resetDb } from "./setup";

const H1 = hashKey("emb_one");
const H2 = hashKey("emb_two");
const H3 = hashKey("emb_three");

type Row = { id: number; name: string; key_hash: string; key_prefix: string; budget_usd: number | null; enabled: number; managed: number };
const row = (name: string) =>
  db.query<Row, [string]>("SELECT * FROM api_keys WHERE name = ? ORDER BY managed DESC").get(name);

function addUnmanaged(name: string, raw: string) {
  db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, ?, ?)", [hashKey(raw), raw.slice(0, 12) + "...", name]);
  return row(name)!;
}

// ── Migration ────────────────────────────────────────────────────────────────

describe("migrate", () => {
  test("adds managed column to an old api_keys table, preserving rows", () => {
    const old = new Database(":memory:");
    old.run(`CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,
      name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, budget_usd REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    old.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES ('h', 'p', 'legacy')");

    migrate(old);
    migrate(old); // idempotent

    const cols = old.query<{ name: string }, []>("PRAGMA table_info(api_keys)").all().map(c => c.name);
    expect(cols).toContain("managed");
    expect(old.query("SELECT name, managed FROM api_keys").all()).toEqual([{ name: "legacy", managed: 0 }]);
  });

  test("moves hit statistics into cache_hits, preserving counts, and dates cold entries by creation", () => {
    const old = new Database(":memory:");
    old.run(`CREATE TABLE embeddings_cache (
      cache_key TEXT PRIMARY KEY, model TEXT NOT NULL, embedding BLOB NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0, hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), last_hit TEXT)`);
    old.run(`INSERT INTO embeddings_cache (cache_key, model, embedding, hit_count, created_at, last_hit) VALUES
      ('hit', 'm', '[1]', 4, '2026-01-01 00:00:00', '2026-02-01 00:00:00'),
      ('nolast', 'm', '[2]', 2, '2026-01-01 00:00:00', NULL),
      ('cold', 'm', '[3]', 0, '2026-01-01 00:00:00', NULL)`);

    migrate(old);
    migrate(old); // idempotent: no duplicate copy

    expect(old.query("SELECT * FROM cache_hits ORDER BY cache_key").all()).toEqual([
      { cache_key: "cold", hit_count: 0, last_hit: "2026-01-01 00:00:00" },
      { cache_key: "hit", hit_count: 4, last_hit: "2026-02-01 00:00:00" },
      { cache_key: "nolast", hit_count: 2, last_hit: "2026-01-01 00:00:00" },
    ]);
  });

  test("the live schema has the managed column", () => {
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(api_keys)").all().map(c => c.name);
    expect(cols).toContain("managed");
  });
});

// ── Parsing ──────────────────────────────────────────────────────────────────

describe("parseManagedKeys", () => {
  test("accepts a valid file and defaults budget_usd to null", () => {
    const keys = parseManagedKeys(JSON.stringify([
      { name: "vulcan", key_sha256: H1 },
      { name: "budgeted", key_sha256: H2, budget_usd: 2.5 },
      { name: "nullbudget", key_sha256: H3, budget_usd: null },
    ]));
    expect(keys).toEqual([
      { name: "vulcan", key_sha256: H1, budget_usd: null },
      { name: "budgeted", key_sha256: H2, budget_usd: 2.5 },
      { name: "nullbudget", key_sha256: H3, budget_usd: null },
    ]);
  });

  test("accepts an empty array", () => {
    expect(parseManagedKeys("[]")).toEqual([]);
  });

  const bad: [string, string][] = [
    ["invalid JSON", "{nope"],
    ["non-array top level", JSON.stringify({ name: "x", key_sha256: H1 })],
    ["non-object entry", JSON.stringify(["x"])],
    ["missing name", JSON.stringify([{ key_sha256: H1 }])],
    ["empty name", JSON.stringify([{ name: " ", key_sha256: H1 }])],
    ["missing hash", JSON.stringify([{ name: "x" }])],
    ["short hash", JSON.stringify([{ name: "x", key_sha256: "abc123" }])],
    ["uppercase hash", JSON.stringify([{ name: "x", key_sha256: H1.toUpperCase() }])],
    ["non-hex hash", JSON.stringify([{ name: "x", key_sha256: "z".repeat(64) }])],
    ["string budget", JSON.stringify([{ name: "x", key_sha256: H1, budget_usd: "5" }])],
    ["negative budget", JSON.stringify([{ name: "x", key_sha256: H1, budget_usd: -1 }])],
    ["unknown field", JSON.stringify([{ name: "x", key_sha256: H1, budget: 5 }])],
    ["duplicate name", JSON.stringify([{ name: "x", key_sha256: H1 }, { name: "x", key_sha256: H2 }])],
    ["duplicate hash", JSON.stringify([{ name: "x", key_sha256: H1 }, { name: "y", key_sha256: H1 }])],
  ];
  for (const [label, text] of bad) {
    test(`rejects ${label}`, () => {
      expect(() => parseManagedKeys(text)).toThrow(ManagedKeysError);
    });
  }
});

describe("loadManagedKeysFile", () => {
  test("rejects a missing file", async () => {
    await expect(loadManagedKeysFile("/nonexistent/managed-keys.json")).rejects.toThrow(/file not found/);
  });

  test("prefixes errors with the path", async () => {
    const path = join(process.env.TMPDIR ?? "/tmp", `managed-keys-${Date.now()}.json`);
    await Bun.write(path, "[{\"name\": \"x\"}]");
    await expect(loadManagedKeysFile(path)).rejects.toThrow(path);
  });
});

// ── Reconciliation ───────────────────────────────────────────────────────────

describe("reconcileManagedKeys", () => {
  beforeEach(resetDb);

  test("inserts new keys as managed and enabled; they authenticate", () => {
    const r = reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: 3 }]);
    expect(r.inserted).toEqual(["vulcan"]);
    expect(row("vulcan")).toMatchObject({
      key_hash: H1, key_prefix: "managed:" + H1.slice(0, 8), budget_usd: 3, enabled: 1, managed: 1,
    });
    expect(lookupApiKey("emb_one")?.name).toBe("vulcan");
  });

  test("is idempotent", () => {
    reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    const r = reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    expect(r).toMatchObject({ inserted: [], updated: [], unchanged: ["vulcan"], disabled: [] });
  });

  test("rotates the hash and updates the budget of an existing managed key, keeping its id", () => {
    reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    const before = row("vulcan")!;
    const r = reconcileManagedKeys([{ name: "vulcan", key_sha256: H2, budget_usd: 7 }]);
    expect(r.updated).toEqual(["vulcan"]);
    expect(row("vulcan")).toMatchObject({ id: before.id, key_hash: H2, budget_usd: 7, enabled: 1 });
    expect(lookupApiKey("emb_one")).toBeNull();
    expect(lookupApiKey("emb_two")?.name).toBe("vulcan");
  });

  test("disables (not deletes) managed keys removed from the file, keeping history", () => {
    reconcileManagedKeys([{ name: "gone", key_sha256: H1, budget_usd: null }]);
    const id = row("gone")!.id;
    db.run("INSERT INTO requests (key_id, model, cost_usd) VALUES (?, 'm', 0.5)", [id]);

    const r = reconcileManagedKeys([]);
    expect(r.disabled).toEqual(["gone"]);
    expect(row("gone")).toMatchObject({ id, enabled: 0, managed: 1 });
    expect(db.query("SELECT COUNT(*) AS n FROM requests WHERE key_id = ?").get(id)).toEqual({ n: 1 });
    expect(lookupApiKey("emb_one")).toBeNull();

    // A disabled key reported only once
    expect(reconcileManagedKeys([]).disabled).toEqual([]);
  });

  test("re-enables a managed key that returns to the file", () => {
    reconcileManagedKeys([{ name: "back", key_sha256: H1, budget_usd: null }]);
    reconcileManagedKeys([]);
    const r = reconcileManagedKeys([{ name: "back", key_sha256: H1, budget_usd: null }]);
    expect(r.updated).toEqual(["back"]);
    expect(row("back")!.enabled).toBe(1);
  });

  test("never touches unmanaged keys", () => {
    const u = addUnmanaged("dashboard-key", "emb_dash");
    db.run("UPDATE api_keys SET enabled = 0, budget_usd = 1 WHERE id = ?", [u.id]);
    reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    reconcileManagedKeys([]);
    expect(row("dashboard-key")).toEqual({ ...u, enabled: 0, budget_usd: 1 });
  });

  test("skips an entry whose name collides with an unmanaged key", () => {
    const u = addUnmanaged("shared", "emb_dash");
    const r = reconcileManagedKeys([
      { name: "shared", key_sha256: H1, budget_usd: 5 },
      { name: "other", key_sha256: H2, budget_usd: null },
    ]);
    expect(r.skipped.map(s => s.name)).toEqual(["shared"]);
    expect(r.inserted).toEqual(["other"]);
    expect(row("shared")).toEqual(u);
    expect(lookupApiKey("emb_one")).toBeNull();
  });

  test("skips an entry whose hash collides with an unmanaged key", () => {
    addUnmanaged("dash", "emb_one");
    const r = reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    expect(r.skipped.map(s => s.name)).toEqual(["vulcan"]);
    expect(row("vulcan")).toBeNull();
    expect(lookupApiKey("emb_one")?.name).toBe("dash");
  });

  test("handles a key moving to a new name and two names swapping keys", () => {
    reconcileManagedKeys([
      { name: "a", key_sha256: H1, budget_usd: null },
      { name: "b", key_sha256: H2, budget_usd: null },
    ]);
    reconcileManagedKeys([
      { name: "a", key_sha256: H2, budget_usd: null },
      { name: "b", key_sha256: H1, budget_usd: null },
    ]);
    expect(lookupApiKey("emb_one")?.name).toBe("b");
    expect(lookupApiKey("emb_two")?.name).toBe("a");

    reconcileManagedKeys([{ name: "c", key_sha256: H1, budget_usd: null }]);
    expect(lookupApiKey("emb_one")?.name).toBe("c");
    expect(row("a")!.enabled).toBe(0);
    expect(row("b")!.enabled).toBe(0);
  });
});

// ── Admin API ────────────────────────────────────────────────────────────────

describe("admin API with managed keys", () => {
  beforeEach(resetDb);

  const req = (method: string, path: string, body?: object) => new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: "Bearer test-admin-key", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });

  test("token list and detail include managed", async () => {
    reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    addUnmanaged("dash", "emb_dash");
    const list = await (await handleAdmin(req("GET", "/admin/tokens"), "/admin/tokens")).json() as Row[];
    expect(Object.fromEntries(list.map(t => [t.name, t.managed]))).toEqual({ vulcan: 1, dash: 0 });

    const id = row("vulcan")!.id;
    const detail = await (await handleAdmin(req("GET", `/admin/tokens/${id}`), `/admin/tokens/${id}`)).json() as Row;
    expect(detail.managed).toBe(1);
  });

  test("PATCH and DELETE on a managed key return 409 and change nothing", async () => {
    reconcileManagedKeys([{ name: "vulcan", key_sha256: H1, budget_usd: null }]);
    const before = row("vulcan")!;
    const path = `/admin/tokens/${before.id}`;

    const patch = await handleAdmin(req("PATCH", path, { enabled: false }), path);
    expect(patch.status).toBe(409);
    expect(((await patch.json()) as { error: string }).error).toMatch(/MANAGED_KEYS_FILE/);

    const del = await handleAdmin(req("DELETE", path), path);
    expect(del.status).toBe(409);
    expect(row("vulcan")).toEqual(before);
  });

  test("PATCH and DELETE on unmanaged keys still work", async () => {
    const u = addUnmanaged("dash", "emb_dash");
    const path = `/admin/tokens/${u.id}`;
    expect((await handleAdmin(req("PATCH", path, { enabled: false }), path)).status).toBe(200);
    expect((await handleAdmin(req("DELETE", path), path)).status).toBe(200);
    expect(row("dash")).toBeNull();
  });
});

// ── Startup ──────────────────────────────────────────────────────────────────

describe("startup with MANAGED_KEYS_FILE", () => {
  test("exits non-zero on an invalid file", async () => {
    const path = join(process.env.TMPDIR ?? "/tmp", `managed-keys-bad-${Date.now()}.json`);
    await Bun.write(path, JSON.stringify([{ name: "x", key_sha256: "not-a-hash" }]));
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts")], {
      env: { ...process.env, DB_PATH: ":memory:", ADMIN_KEY: "k", PORT: "0", MANAGED_KEYS_FILE: path },
      stdout: "pipe", stderr: "pipe",
    });
    const code = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(code).not.toBe(0);
    expect(stderr).toContain("FATAL: MANAGED_KEYS_FILE");
    expect(stderr).toContain("key_sha256");
  });
});
