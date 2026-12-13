// One-off, offline conversion of cached vectors from JSON text (before format
// version 3) to little-endian float32 BLOBs, followed by VACUUM to give back the
// space. Run it while the server is stopped:
//
//   DB_PATH=/data/data.db bun run src/convert-vectors.ts
//
// The server refuses to start on a database that still needs it.
import { Database } from "bun:sqlite";
import { vectorProblem } from "./vectors";

/** PRAGMA user_version from which cached vectors are float32 BLOBs. */
export const VECTOR_FORMAT_VERSION = 3;

export type ConversionResult = { converted: number; dropped: number };

/**
 * Convert every JSON-text vector in `target` to float32 and set user_version.
 * Entries whose text isn't a valid vector are deleted (with their hit rows).
 * Batches commit as they go, so an interrupted run resumes where it stopped.
 */
export function convertVectors(target: Database, log: (msg: string) => void = () => {}): ConversionResult {
  const result = { converted: 0, dropped: 0 };
  const hasCache = target.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embeddings_cache'").get();
  if (hasCache) {
    const total = target.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM embeddings_cache").get()!.n;
    const select = target.query<{ rowid: number; cache_key: string; embedding: string | Uint8Array }, [number]>(
      "SELECT rowid, cache_key, embedding FROM embeddings_cache WHERE rowid > ? ORDER BY rowid LIMIT 500"
    );
    const update = target.prepare("UPDATE embeddings_cache SET embedding = ? WHERE rowid = ?");
    const dropHits = target.prepare("DELETE FROM cache_hits WHERE cache_key = ?");
    const drop = target.prepare("DELETE FROM embeddings_cache WHERE rowid = ?");
    let last = 0;
    let seen = 0;
    let reported = 0;
    for (;;) {
      const rows = select.all(last);
      if (rows.length === 0) break;
      target.transaction(() => {
        for (const r of rows) {
          last = r.rowid;
          if (typeof r.embedding !== "string") continue; // already a BLOB
          let values: unknown;
          try { values = JSON.parse(r.embedding); } catch { values = undefined; }
          if (vectorProblem(values)) {
            // cache_hits first, so the cache_stats triggers still find the entry's model
            dropHits.run(r.cache_key);
            drop.run(r.rowid);
            result.dropped++;
            continue;
          }
          const f32 = Float32Array.from(values as number[]);
          update.run(new Uint8Array(f32.buffer), r.rowid);
          result.converted++;
        }
      })();
      seen += rows.length;
      if (seen - reported >= 10_000) {
        reported = seen;
        log(`  ${seen} of ${total} entries`);
      }
    }
  }
  target.run(`PRAGMA user_version = ${VECTOR_FORMAT_VERSION}`);
  return result;
}

if (import.meta.main) {
  const path = process.env.DB_PATH ?? new URL("../data.db", import.meta.url).pathname; // the project root, as in db.ts
  const db = new Database(path);
  // Fails at once if anything else, such as a running server, has the database open.
  db.run("PRAGMA busy_timeout = 0");
  db.run("PRAGMA locking_mode = EXCLUSIVE");
  try {
    db.run("BEGIN EXCLUSIVE");
    db.run("COMMIT");
  } catch {
    console.error(`${path} is in use. Stop the server first.`);
    process.exit(1);
  }

  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (user_version >= VECTOR_FORMAT_VERSION) {
    console.log(`${path}: vectors are already stored as float32; nothing to do.`);
    process.exit(0);
  }

  const size = () => {
    const q = (p: string) => (db.query(`PRAGMA ${p}`).values()[0]![0] as number);
    return ((q("page_count") * q("page_size")) / 1e9).toFixed(2) + " GB";
  };
  console.log(`Converting cached vectors in ${path} (${size()}) to float32…`);
  let t = performance.now();
  const r = convertVectors(db, console.log);
  console.log(`Converted ${r.converted} vectors, dropped ${r.dropped} unreadable ones, in ${((performance.now() - t) / 1000).toFixed(0)} s.`);

  console.log("Compacting (VACUUM)…");
  t = performance.now();
  db.run("VACUUM");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  console.log(`Done in ${((performance.now() - t) / 1000).toFixed(0)} s; the database is now ${size()}.`);
  db.close();
}
