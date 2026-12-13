import { db } from "./db";

/**
 * Liveness for container health checks and monitors: answers 200 while the
 * server is serving and its database answers a query, 503 otherwise.
 * Unauthenticated, so it reports nothing beyond that.
 */
export function handleHealth(): Response {
  try {
    db.query("SELECT 1 FROM api_keys LIMIT 1").get();
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("Health check failed:", (err as Error).message);
    return Response.json({ status: "error", error: "database unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
