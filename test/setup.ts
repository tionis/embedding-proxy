import { db } from "../db";
import { upstreamOptions } from "../upstream";

// Keep retry backoff out of test run time.
upstreamOptions.backoffMs = 1;

/** Wipe all rows between tests for isolation. */
export function resetDb() {
  db.run("DELETE FROM requests");
  db.run("DELETE FROM embeddings_cache");
  db.run("DELETE FROM cache_hits");
  db.run("DELETE FROM api_keys");
}
