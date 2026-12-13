// Housekeeping that keeps the database from growing without bound: pruning old
// request rows, evicting least recently used cache entries, and compacting.
import { db, CACHE_TABLES } from "./db";

function envInt(name: string): number {
  const n = parseInt(process.env[name] ?? "0");
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Settings; mutable so tests can change them. 0 turns a limit off. */
export const maintenanceOptions = {
  /** Delete `requests` rows older than this many days. usage_daily keeps their totals. */
  requestRetentionDays: envInt("REQUEST_RETENTION_DAYS"),
  /** Keep at most this many cached results (vectors and answers), evicting the least recently used. */
  cacheMaxEntries: envInt("CACHE_MAX_ENTRIES"),
  /** Rows deleted per transaction; the event loop gets a turn between batches. */
  batch: 1000,
  /** Cache entries are ~30 KB each, so they go in smaller batches (~30 ms each). */
  cacheBatch: 100,
  intervalMs: 60 * 60 * 1000,
};

/** Delete request rows older than the retention period, oldest first. Returns how many. */
export async function pruneRequests(): Promise<number> {
  const days = maintenanceOptions.requestRetentionDays;
  if (days <= 0) return 0;
  const cutoff = `-${days} days`;
  let total = 0;
  for (;;) {
    // Rows are inserted in time order, so the oldest are the lowest ids: each batch
    // reads only the start of the table, and a short batch means none are left.
    const n = db.query<[number], [string, number]>(`
      DELETE FROM requests
      WHERE id IN (SELECT id FROM requests ORDER BY id LIMIT ?2)
        AND created_at < datetime('now', ?1)
      RETURNING 1
    `).values(cutoff, maintenanceOptions.batch).length;
    total += n;
    if (n < maintenanceOptions.batch) return total;
    await Bun.sleep(0);
  }
}

/** Evict the least recently used entries above CACHE_MAX_ENTRIES. Returns how many. */
export async function evictCache(): Promise<number> {
  const max = maintenanceOptions.cacheMaxEntries;
  if (max <= 0) return 0;
  let total = 0;
  for (;;) {
    const entries = db.query<{ n: number }, []>("SELECT COALESCE(SUM(entries), 0) AS n FROM cache_stats").get()!.n;
    const excess = Math.min(entries - max, maintenanceOptions.cacheBatch);
    if (excess <= 0) return total;
    const evicted = db.transaction(() => {
      const keys = db.query<{ cache_key: string }, [number]>(
        "SELECT cache_key FROM cache_hits ORDER BY last_hit LIMIT ?"
      ).all(excess).map(r => r.cache_key);
      if (keys.length === 0) return 0;
      const marks = keys.map(() => "?").join(", ");
      // cache_hits first, so the cache_stats triggers still find the entry's model.
      db.run(`DELETE FROM cache_hits WHERE cache_key IN (${marks})`, keys);
      let n = 0;
      for (const table of CACHE_TABLES) {
        n += db.query<[number], string[]>(`DELETE FROM ${table} WHERE cache_key IN (${marks}) RETURNING 1`).values(...keys).length;
      }
      return n;
    })();
    total += evicted;
    if (evicted === 0) return total; // only entries without a last-use row are left
    await Bun.sleep(0);
  }
}

export type MaintenanceResult = { requests_pruned: number; cache_evicted: number };

let running: Promise<MaintenanceResult> | null = null;

/** Prune and evict now. Overlapping calls share one run. */
export function runMaintenance(): Promise<MaintenanceResult> {
  running ??= (async () => {
    try {
      const requests_pruned = await pruneRequests();
      const cache_evicted = await evictCache();
      if (requests_pruned || cache_evicted) {
        console.log(`Maintenance: pruned ${requests_pruned} request rows, evicted ${cache_evicted} cache entries`);
      }
      return { requests_pruned, cache_evicted };
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Run maintenance shortly after startup and then every hour, if any limit is set. */
export function startMaintenance(): void {
  if (!maintenanceOptions.requestRetentionDays && !maintenanceOptions.cacheMaxEntries) return;
  const run = () => runMaintenance().catch(err => console.error("Maintenance failed:", (err as Error).message));
  setTimeout(run, 10_000).unref();
  setInterval(run, maintenanceOptions.intervalMs).unref();
}

/** Size of the database file and how much of it is free pages, which VACUUM would return. */
export function databaseSize(): { size_bytes: number; free_bytes: number } {
  const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
  const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
  const free = db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()!.freelist_count;
  return { size_bytes: pages * pageSize, free_bytes: free * pageSize };
}

/**
 * Rebuild the database without its free pages and shrink the file. Blocks every
 * other request while it runs, and needs free disk space about the database's size.
 */
export function vacuum(): { before_bytes: number; after_bytes: number } {
  const before_bytes = databaseSize().size_bytes;
  db.run("VACUUM");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  return { before_bytes, after_bytes: databaseSize().size_bytes };
}
