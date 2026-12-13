import { Database } from "bun:sqlite";
import { join } from "path";
import { VECTOR_FORMAT_VERSION } from "./convert-vectors";

// The default is data.db in the project root, where it was before the sources moved to src/.
const DB_PATH = process.env.DB_PATH ?? join(import.meta.dir, "..", "data.db");

export const db = new Database(DB_PATH, { create: true });

db.run("PRAGMA journal_mode = WAL");
// In WAL mode NORMAL cannot corrupt the database; a power loss may only drop the
// most recent commits. FULL costs an fsync per commit, which dominated cache-hit latency.
db.run("PRAGMA synchronous = NORMAL");
db.run("PRAGMA foreign_keys = ON");

// Schema versioning — bump SCHEMA_VERSION when making breaking changes
const SCHEMA_VERSION = 2;
const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;

if (user_version < SCHEMA_VERSION) {
  // Drop old tables if upgrading from v1 (tokens→usd, requests columns changed)
  if (user_version < 2) {
    db.run("DROP TABLE IF EXISTS requests");
    db.run("DROP TABLE IF EXISTS api_keys");
    db.run("DROP TABLE IF EXISTS embeddings_cache");
  }
  db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

db.run(`
  CREATE TABLE IF NOT EXISTS api_keys (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    key_hash   TEXT    NOT NULL UNIQUE,
    key_prefix TEXT    NOT NULL,
    name       TEXT    NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 1,
    budget_usd REAL,                         -- NULL = unlimited, in dollars
    managed    INTEGER NOT NULL DEFAULT 0,   -- 1 = declared in MANAGED_KEYS_FILE, read-only via admin API
    created_at TEXT    NOT NULL DEFAULT (datetime('now'))
  )
`);

// One row per API call. Tracks cache hits and upstream cost separately.
db.run(`
  CREATE TABLE IF NOT EXISTS requests (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id         INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    model          TEXT    NOT NULL,
    kind           TEXT    NOT NULL DEFAULT 'embeddings', -- embeddings, clip, …
    input_count    INTEGER NOT NULL DEFAULT 1,  -- total inputs in the call
    cache_hits     INTEGER NOT NULL DEFAULT 0,  -- how many were served from cache
    upstream_count INTEGER NOT NULL DEFAULT 0,  -- how many went to OpenRouter
    upstream_tokens INTEGER NOT NULL DEFAULT 0, -- tokens reported by OpenRouter
    cost_usd       REAL    NOT NULL DEFAULT 0,  -- USD charged by OpenRouter (0 for fully cached)
    created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
  )
`);

db.run("CREATE INDEX IF NOT EXISTS idx_requests_key_id ON requests(key_id)");
db.run("CREATE INDEX IF NOT EXISTS idx_requests_model   ON requests(model)");

db.run(`
  CREATE TABLE IF NOT EXISTS embeddings_cache (
    cache_key  TEXT    PRIMARY KEY,
    model      TEXT    NOT NULL,
    kind       TEXT    NOT NULL DEFAULT 'embeddings', -- embeddings or clip
    embedding  BLOB    NOT NULL,             -- little-endian float32 (JSON text before user_version 3)
    tokens     INTEGER NOT NULL DEFAULT 0,
    hit_count  INTEGER NOT NULL DEFAULT 0,   -- unused since cache_hits; kept so old DBs need no rewrite
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    last_hit   TEXT                          -- unused since cache_hits
  )
`);

// One cached JSON result per row: an answer of a decision model (one question about
// one state) or an extraction reply (one request). Hits and last use are kept in
// cache_hits, as for vectors.
db.run(`
  CREATE TABLE IF NOT EXISTS results_cache (
    cache_key  TEXT    PRIMARY KEY,
    kind       TEXT    NOT NULL,             -- decisions or extractions
    model      TEXT    NOT NULL,             -- the model requested
    snapshot   TEXT,                         -- the dated model that answered
    provider   TEXT,
    result     TEXT    NOT NULL,             -- the answer or reply, as JSON
    tokens     INTEGER NOT NULL DEFAULT 0,   -- input tokens (a call's, spread over its questions)
    created_at TEXT    NOT NULL DEFAULT (datetime('now'))
  ) WITHOUT ROWID
`);

/** Every table of cached results; each keys its rows by a cache_key also used in cache_hits. */
export const CACHE_TABLES = ["embeddings_cache", "results_cache"] as const;

migrate(db);
requireFloat32Vectors(db);

/**
 * Vectors are stored as float32 BLOBs from format version 3. Older databases are
 * converted offline by convert-vectors.ts; until then the server refuses to start
 * rather than mix formats. A database without cached vectors needs no conversion.
 */
function requireFloat32Vectors(target: Database) {
  const { user_version } = target.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (user_version >= VECTOR_FORMAT_VERSION) return;
  if (target.query("SELECT 1 FROM embeddings_cache LIMIT 1").get()) {
    console.error(
      "FATAL: the cache still holds vectors in the old JSON text format. Stop the server and run " +
      "`bun run src/convert-vectors.ts` with the same DB_PATH (in the container: " +
      "`bun run /app/src/convert-vectors.ts`), then start it again. See README, \"Converting the vector cache\"."
    );
    process.exit(1);
  }
  target.run(`PRAGMA user_version = ${VECTOR_FORMAT_VERSION}`);
}

/**
 * Additive, data-preserving migrations for databases created by older versions.
 * Safe to run repeatedly.
 */
export function migrate(target: Database) {
  const cols = target.query<{ name: string }, []>("PRAGMA table_info(api_keys)").all();
  if (cols.length > 0 && !cols.some(c => c.name === "managed")) {
    target.run("ALTER TABLE api_keys ADD COLUMN managed INTEGER NOT NULL DEFAULT 0");
  }

  // Hit statistics live in their own small table: updating them in
  // embeddings_cache rewrote each ~30 KB row (vector included) on every hit.
  const hasHits = target.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cache_hits'").get();
  if (!hasHits) {
    target.transaction(() => {
      target.run(`
        CREATE TABLE cache_hits (
          cache_key TEXT    PRIMARY KEY,
          hit_count INTEGER NOT NULL,
          last_hit  TEXT    NOT NULL
        ) WITHOUT ROWID
      `);
      const hasCache = target.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embeddings_cache'").get();
      if (hasCache) {
        target.run(`
          INSERT INTO cache_hits (cache_key, hit_count, last_hit)
          SELECT cache_key, hit_count, COALESCE(last_hit, created_at)
          FROM embeddings_cache WHERE hit_count > 0
        `);
      }
    })();
  }

  migrateKind(target);
  migrateSummaries(target);
  migrateLastUse(target);
}

/**
 * Which kind of request (embeddings, clip, …) a row is about. A model belongs to one
 * kind, so it is a plain column, not part of any key. Rows from before it existed are
 * filled in from the model name: immich passthroughs and immich model names (which,
 * unlike OpenRouter IDs, have no slash) are clip, the rest embeddings. The legacy bare
 * OpenAI names are the one slashless exception. Tables created later get the column
 * in their definition.
 */
function migrateKind(target: Database) {
  // Declared here, not at module level: migrate() runs while this module is still loading.
  const LEGACY_KIND = `CASE WHEN model LIKE 'immich:%' OR (model NOT LIKE '%/%' AND model NOT LIKE 'text-embedding-%')
    THEN 'clip' ELSE 'embeddings' END`;
  target.transaction(() => {
    for (const table of ["requests", "usage_daily", "embeddings_cache", "cache_stats"]) {
      const cols = target.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      if (cols.length === 0 || cols.some(c => c.name === "kind")) continue;
      target.run(`ALTER TABLE ${table} ADD COLUMN kind TEXT NOT NULL DEFAULT 'embeddings'`);
      target.run(`UPDATE ${table} SET kind = ${LEGACY_KIND} WHERE ${LEGACY_KIND} <> 'embeddings'`);
    }
  })();
}

/**
 * Every cache entry has a cache_hits row whose last_hit is its last use, indexed so
 * that the least recently used entries can be found without reading the vectors.
 * Entries stored before this had a row only once hit; they get one dated when they
 * were stored. Runs once: the index marks it done.
 */
function migrateLastUse(target: Database) {
  const exists = (type: string, name: string) =>
    !!target.query("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name);
  if (!exists("table", "embeddings_cache") || !exists("table", "cache_hits")) return;
  if (exists("index", "idx_cache_hits_last_hit")) return;
  target.transaction(() => {
    target.run(`
      INSERT INTO cache_hits (cache_key, hit_count, last_hit)
      SELECT cache_key, 0, created_at FROM embeddings_cache
      WHERE cache_key NOT IN (SELECT cache_key FROM cache_hits)
    `);
    target.run("CREATE INDEX idx_cache_hits_last_hit ON cache_hits(last_hit)");
  })();
}

/**
 * Running totals the dashboard and budget checks read instead of scanning
 * requests and embeddings_cache, which grow without bound. Triggers keep them
 * in step with every write, whichever code path makes it.
 */
function migrateSummaries(target: Database) {
  const exists = (name: string) =>
    !!target.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  if (!exists("usage_daily")) {
    target.transaction(() => {
      // One row per key, model and UTC day. Deleting a key deletes its rows.
      target.run(`
        CREATE TABLE usage_daily (
          key_id          INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
          model           TEXT    NOT NULL,
          kind            TEXT    NOT NULL DEFAULT 'embeddings',
          day             TEXT    NOT NULL,
          requests        INTEGER NOT NULL DEFAULT 0,
          inputs          INTEGER NOT NULL DEFAULT 0,
          cache_hits      INTEGER NOT NULL DEFAULT 0,
          upstream_count  INTEGER NOT NULL DEFAULT 0,
          upstream_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd        REAL    NOT NULL DEFAULT 0,
          first_request   TEXT    NOT NULL,
          last_request    TEXT    NOT NULL,
          PRIMARY KEY (key_id, model, day)
        ) WITHOUT ROWID
      `);
      target.run("CREATE INDEX idx_usage_daily_day ON usage_daily(day)");
      if (exists("requests")) {
        target.run(`
          INSERT INTO usage_daily (key_id, model, kind, day, requests, inputs, cache_hits, upstream_count,
                                   upstream_tokens, cost_usd, first_request, last_request)
          SELECT key_id, model, MAX(kind), date(created_at), COUNT(*), SUM(input_count), SUM(cache_hits),
                 SUM(upstream_count), SUM(upstream_tokens), SUM(cost_usd), MIN(created_at), MAX(created_at)
          FROM requests GROUP BY key_id, model, date(created_at)
        `);
      }
    })();
  }
  // The trigger before kind existed was requests_usage_daily.
  target.run("DROP TRIGGER IF EXISTS requests_usage_daily");
  if (exists("requests")) target.run(`
    CREATE TRIGGER IF NOT EXISTS requests_usage_daily_v2 AFTER INSERT ON requests BEGIN
      INSERT INTO usage_daily (key_id, model, kind, day, requests, inputs, cache_hits, upstream_count,
                               upstream_tokens, cost_usd, first_request, last_request)
      VALUES (NEW.key_id, NEW.model, NEW.kind, date(NEW.created_at), 1, NEW.input_count, NEW.cache_hits,
              NEW.upstream_count, NEW.upstream_tokens, NEW.cost_usd, NEW.created_at, NEW.created_at)
      ON CONFLICT (key_id, model, day) DO UPDATE SET
        requests        = requests + 1,
        inputs          = inputs + excluded.inputs,
        cache_hits      = cache_hits + excluded.cache_hits,
        upstream_count  = upstream_count + excluded.upstream_count,
        upstream_tokens = upstream_tokens + excluded.upstream_tokens,
        cost_usd        = cost_usd + excluded.cost_usd,
        last_request    = excluded.last_request;
    END
  `);

  if (!exists("cache_stats")) {
    target.transaction(() => {
      target.run(`
        CREATE TABLE cache_stats (
          model   TEXT    PRIMARY KEY,
          kind    TEXT    NOT NULL DEFAULT 'embeddings',
          entries INTEGER NOT NULL DEFAULT 0,
          tokens  INTEGER NOT NULL DEFAULT 0,
          hits    INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID
      `);
      if (exists("embeddings_cache")) {
        target.run(`
          INSERT INTO cache_stats (model, kind, entries, tokens)
          SELECT model, MAX(kind), COUNT(*), SUM(tokens) FROM embeddings_cache GROUP BY model
        `);
        target.run(`
          UPDATE cache_stats SET hits = (
            SELECT COALESCE(SUM(h.hit_count), 0)
            FROM cache_hits h JOIN embeddings_cache c USING (cache_key)
            WHERE c.model = cache_stats.model
          )
        `);
      }
    })();
  }
  // Hits are attributed to the entry's model; cache_hits rows must be deleted
  // before their embeddings_cache rows (as admin.ts does) to be subtracted.
  if (!exists("embeddings_cache") || !exists("cache_hits")) return;
  // The insert trigger before kind existed was cache_stats_insert.
  target.run("DROP TRIGGER IF EXISTS cache_stats_insert");
  target.run(`
    CREATE TRIGGER IF NOT EXISTS cache_stats_insert_v2 AFTER INSERT ON embeddings_cache BEGIN
      INSERT INTO cache_stats (model, kind, entries, tokens) VALUES (NEW.model, NEW.kind, 1, NEW.tokens)
      ON CONFLICT (model) DO UPDATE SET entries = entries + 1, tokens = tokens + excluded.tokens;
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS cache_stats_delete AFTER DELETE ON embeddings_cache BEGIN
      UPDATE cache_stats SET entries = entries - 1, tokens = tokens - OLD.tokens WHERE model = OLD.model;
      DELETE FROM cache_stats WHERE model = OLD.model AND entries <= 0;
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS cache_stats_hit_insert AFTER INSERT ON cache_hits BEGIN
      UPDATE cache_stats SET hits = hits + NEW.hit_count
      WHERE model = (SELECT model FROM embeddings_cache WHERE cache_key = NEW.cache_key);
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS cache_stats_hit_update AFTER UPDATE OF hit_count ON cache_hits BEGIN
      UPDATE cache_stats SET hits = hits + NEW.hit_count - OLD.hit_count
      WHERE model = (SELECT model FROM embeddings_cache WHERE cache_key = NEW.cache_key);
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS cache_stats_hit_delete AFTER DELETE ON cache_hits BEGIN
      UPDATE cache_stats SET hits = hits - OLD.hit_count
      WHERE model = (SELECT model FROM embeddings_cache WHERE cache_key = OLD.cache_key);
    END
  `);
  // The same totals for JSON results. Their hits live in cache_hits too; a key is in
  // one cache table only, so at most one of each pair of hit triggers matches.
  if (!exists("results_cache")) return;
  target.run(`
    CREATE TRIGGER IF NOT EXISTS results_stats_insert AFTER INSERT ON results_cache BEGIN
      INSERT INTO cache_stats (model, kind, entries, tokens) VALUES (NEW.model, NEW.kind, 1, NEW.tokens)
      ON CONFLICT (model) DO UPDATE SET entries = entries + 1, tokens = tokens + excluded.tokens;
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS results_stats_delete AFTER DELETE ON results_cache BEGIN
      UPDATE cache_stats SET entries = entries - 1, tokens = tokens - OLD.tokens WHERE model = OLD.model;
      DELETE FROM cache_stats WHERE model = OLD.model AND entries <= 0;
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS results_stats_update AFTER UPDATE OF tokens ON results_cache BEGIN
      UPDATE cache_stats SET tokens = tokens + NEW.tokens - OLD.tokens WHERE model = OLD.model;
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS results_stats_hit_insert AFTER INSERT ON cache_hits BEGIN
      UPDATE cache_stats SET hits = hits + NEW.hit_count
      WHERE model = (SELECT model FROM results_cache WHERE cache_key = NEW.cache_key);
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS results_stats_hit_update AFTER UPDATE OF hit_count ON cache_hits BEGIN
      UPDATE cache_stats SET hits = hits + NEW.hit_count - OLD.hit_count
      WHERE model = (SELECT model FROM results_cache WHERE cache_key = NEW.cache_key);
    END
  `);
  target.run(`
    CREATE TRIGGER IF NOT EXISTS results_stats_hit_delete AFTER DELETE ON cache_hits BEGIN
      UPDATE cache_stats SET hits = hits - OLD.hit_count
      WHERE model = (SELECT model FROM results_cache WHERE cache_key = OLD.cache_key);
    END
  `);
}

export type ApiKey = {
  id: number;
  key_hash: string;
  key_prefix: string;
  name: string;
  enabled: number;
  budget_usd: number | null;
  managed: number;
  created_at: string;
};
