import { db, type ApiKey } from "./db";
import { createHash } from "crypto";

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function generateKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return "emb_" + Buffer.from(bytes).toString("base64url");
}

export function lookupApiKey(raw: string): ApiKey | null {
  const hash = hashKey(raw);
  return db.query<ApiKey, [string]>(
    "SELECT * FROM api_keys WHERE key_hash = ? AND enabled = 1"
  ).get(hash);
}

export function extractBearer(req: Request): string | null {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  return auth.slice(7).trim();
}

/**
 * Estimated cost of upstream calls still in flight, per key. Spend is only logged
 * when a call returns, so without this, parallel requests from a key near its
 * limit would all pass the check before any of them was counted.
 */
const reservedUsd = new Map<number, number>();

/**
 * Spent USD (only upstream, non-cached costs count), the amount reserved by this
 * key's requests in progress, and whether the key may start another upstream call.
 */
export function checkBudget(keyId: number, budgetUsd: number | null): { ok: boolean; spent: number; reserved: number } {
  const row = db.query<{ spent: number }, [number]>(
    "SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM usage_daily WHERE key_id = ?"
  ).get(keyId);
  const spent = row?.spent ?? 0;
  const reserved = reservedUsd.get(keyId) ?? 0;
  if (budgetUsd === null) return { ok: true, spent, reserved };
  return { ok: spent + reserved < budgetUsd, spent, reserved };
}

/** Hold `usd` against the key's budget until the returned release function is called. */
export function reserveBudget(keyId: number, usd: number): () => void {
  if (!(usd > 0)) return () => {};
  reservedUsd.set(keyId, (reservedUsd.get(keyId) ?? 0) + usd);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (reservedUsd.get(keyId) ?? 0) - usd;
    if (left > 1e-12) reservedUsd.set(keyId, left);
    else reservedUsd.delete(keyId);
  };
}

/**
 * Rough cost of sending `texts` (plus `extraTokens`, e.g. for images) to `model`: about
 * four characters per token, at the average price per token this proxy has paid for
 * the model so far. 0 for a model it has never paid for.
 */
export function estimateUpstreamCost(model: string, texts: Iterable<string>, extraTokens = 0): number {
  const row = db.query<{ cost: number | null; tokens: number | null }, [string]>(
    "SELECT SUM(cost_usd) AS cost, SUM(upstream_tokens) AS tokens FROM usage_daily WHERE model = ? AND upstream_tokens > 0"
  ).get(model);
  if (!row?.tokens || !row.cost) return 0;
  let tokens = extraTokens;
  for (const t of texts) tokens += Math.max(1, Math.ceil(t.length / 4));
  return (row.cost / row.tokens) * tokens;
}
