import { db } from "../src/db";
import { upstreamOptions } from "../src/upstream";

// Keep retry backoff out of test run time.
upstreamOptions.backoffMs = 1;

/** Wipe all rows between tests for isolation. */
export function resetDb() {
  db.run("DELETE FROM requests");
  db.run("DELETE FROM embeddings_cache");
  db.run("DELETE FROM decisions_cache");
  db.run("DELETE FROM cache_hits");
  db.run("DELETE FROM api_keys");
  db.run("DELETE FROM usage_daily");
  db.run("DELETE FROM cache_stats");
}
