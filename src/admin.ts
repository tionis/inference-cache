import { upstreamConfigured } from "./upstream";
import { runnerStatus } from "./runners";
import { db, CACHE_TABLES } from "./db";
import { generateKey, hashKey } from "./auth";
import { createHash, timingSafeEqual } from "crypto";
import { databaseSize, maintenanceOptions, runMaintenance, vacuum } from "./maintenance";

const ADMIN_KEY = process.env.ADMIN_KEY ?? "";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ADMIN_DIGEST = createHash("sha256").update(`Bearer ${ADMIN_KEY}`).digest();

/** Compares digests in constant time, so response timing reveals nothing about the key. */
function checkAdmin(req: Request): boolean {
  if (!ADMIN_KEY) return false;
  const auth = req.headers.get("authorization") ?? "";
  return timingSafeEqual(createHash("sha256").update(auth).digest(), ADMIN_DIGEST);
}

// --- Token CRUD ---

function listTokens() {
  return db.query<{
    id: number; name: string; key_prefix: string; enabled: number;
    budget_usd: number | null; managed: number; created_at: string;
    total_requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number;
    upstream_tokens: number; total_cost_usd: number; last_request: string | null;
  }, []>(`
    SELECT
      k.id, k.name, k.key_prefix, k.enabled, k.budget_usd, k.managed, k.created_at,
      COALESCE(SUM(u.requests), 0)        AS total_requests,
      COALESCE(SUM(u.inputs), 0)          AS total_inputs,
      COALESCE(SUM(u.cache_hits), 0)      AS cache_hits,
      COALESCE(SUM(u.upstream_count), 0)  AS upstream_count,
      COALESCE(SUM(u.upstream_tokens), 0) AS upstream_tokens,
      COALESCE(SUM(u.cost_usd), 0)        AS total_cost_usd,
      MAX(u.last_request)                 AS last_request
    FROM api_keys k
    LEFT JOIN usage_daily u ON u.key_id = k.id
    GROUP BY k.id
    ORDER BY k.created_at DESC
  `).all();
}

function getToken(id: number) {
  const key = db.query<{
    id: number; name: string; key_prefix: string; enabled: number;
    budget_usd: number | null; managed: number; created_at: string;
  }, [number]>(
    "SELECT id, name, key_prefix, enabled, budget_usd, managed, created_at FROM api_keys WHERE id = ?"
  ).get(id);
  if (!key) return null;

  const stats = db.query<{
    total_requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number;
    upstream_tokens: number; total_cost_usd: number;
    first_request: string | null; last_request: string | null;
  }, [number]>(`
    SELECT
      COALESCE(SUM(requests), 0)         AS total_requests,
      COALESCE(SUM(inputs), 0)           AS total_inputs,
      COALESCE(SUM(cache_hits), 0)       AS cache_hits,
      COALESCE(SUM(upstream_count), 0)   AS upstream_count,
      COALESCE(SUM(upstream_tokens), 0)  AS upstream_tokens,
      COALESCE(SUM(cost_usd), 0)         AS total_cost_usd,
      MIN(first_request)                 AS first_request,
      MAX(last_request)                  AS last_request
    FROM usage_daily WHERE key_id = ?
  `).get(id)!;

  const byModel = db.query<{
    model: string; kind: string; requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number; cost_usd: number;
  }, [number]>(`
    SELECT
      model,
      MAX(kind)                         AS kind,
      SUM(requests)                     AS requests,
      SUM(inputs)                       AS total_inputs,
      SUM(cache_hits)                   AS cache_hits,
      SUM(upstream_count)               AS upstream_count,
      SUM(cost_usd)                     AS cost_usd
    FROM usage_daily WHERE key_id = ? GROUP BY model ORDER BY requests DESC
  `).all(id);

  const daily = db.query<{
    date: string; requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number; cost_usd: number;
  }, [number]>(`
    SELECT day AS date, SUM(requests) AS requests, SUM(inputs) AS total_inputs, SUM(cache_hits) AS cache_hits,
           SUM(upstream_count) AS upstream_count, SUM(cost_usd) AS cost_usd
    FROM usage_daily WHERE key_id = ? GROUP BY day ORDER BY day DESC LIMIT 30
  `).all(id);

  return { ...key, stats, by_model: byModel, daily, daily_by_kind: dailyByKind(id) };
}

function createToken(name: string, budgetUsd?: number | null) {
  const raw = generateKey();
  const hash = hashKey(raw);
  const prefix = raw.slice(0, 12) + "...";
  const { lastInsertRowid } = db.run(
    "INSERT INTO api_keys (key_hash, key_prefix, name, budget_usd) VALUES (?, ?, ?, ?)",
    [hash, prefix, name, budgetUsd ?? null]
  );
  return { id: Number(lastInsertRowid), key: raw, prefix, name };
}

function updateToken(id: number, fields: { name?: string; enabled?: boolean; budget_usd?: number | null }) {
  const parts: string[] = [];
  const vals: (string | number | null)[] = [];
  if (fields.name !== undefined)    { parts.push("name = ?");       vals.push(fields.name); }
  if (fields.enabled !== undefined) { parts.push("enabled = ?");    vals.push(fields.enabled ? 1 : 0); }
  if ("budget_usd" in fields)       { parts.push("budget_usd = ?"); vals.push(fields.budget_usd ?? null); }
  if (parts.length === 0) return false;
  vals.push(id);
  db.run(`UPDATE api_keys SET ${parts.join(", ")} WHERE id = ?`, vals);
  return true;
}

function isManaged(id: number): boolean {
  const row = db.query<{ managed: number }, [number]>("SELECT managed FROM api_keys WHERE id = ?").get(id);
  return !!row?.managed;
}

function deleteToken(id: number) {
  db.run("DELETE FROM api_keys WHERE id = ?", [id]);
}

/** Rows a DELETE removed. `.changes` would also count rows the summary triggers touched. */
function deleteCount(sql: string, params: string[] = []): number {
  return db.query<[number], string[]>(`${sql} RETURNING 1`).values(...params).length;
}

// --- Cache stats ---

function cacheStats() {
  const totals = db.query<{
    total_entries: number; total_hits: number; total_tokens: number;
  }, []>(`
    SELECT COALESCE(SUM(entries), 0) AS total_entries,
           COALESCE(SUM(hits), 0)    AS total_hits,
           COALESCE(SUM(tokens), 0)  AS total_tokens
    FROM cache_stats
  `).get()!;

  const byModel = db.query<{ model: string; kind: string; entries: number; tokens: number; hits: number }, []>(`
    SELECT model, kind, entries, tokens, hits FROM cache_stats ORDER BY entries DESC
  `).all();

  return { ...totals, by_model: byModel };
}

// --- Global stats ---

function globalStats() {
  const totals = db.query<{
    total_requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number;
    upstream_tokens: number; total_cost_usd: number;
  }, []>(`
    SELECT
      COALESCE(SUM(requests), 0)        AS total_requests,
      COALESCE(SUM(inputs), 0)          AS total_inputs,
      COALESCE(SUM(cache_hits), 0)      AS cache_hits,
      COALESCE(SUM(upstream_count), 0)  AS upstream_count,
      COALESCE(SUM(upstream_tokens), 0) AS upstream_tokens,
      COALESCE(SUM(cost_usd), 0)        AS total_cost_usd
    FROM usage_daily
  `).get()!;

  const daily = db.query<{
    date: string; requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number; cost_usd: number;
  }, []>(`
    SELECT
      day                               AS date,
      SUM(requests)                     AS requests,
      SUM(inputs)                       AS total_inputs,
      SUM(cache_hits)                   AS cache_hits,
      SUM(upstream_count)               AS upstream_count,
      SUM(cost_usd)                     AS cost_usd
    FROM usage_daily GROUP BY day ORDER BY day DESC LIMIT 30
  `).all();

  const byModel = db.query<{
    model: string; kind: string; total_inputs: number; cache_hits: number;
    upstream_count: number; cost_usd: number;
  }, []>(`
    SELECT
      model,
      MAX(kind)                        AS kind,
      SUM(inputs)                      AS total_inputs,
      SUM(cache_hits)                  AS cache_hits,
      SUM(upstream_count)              AS upstream_count,
      SUM(cost_usd)                    AS cost_usd
    FROM usage_daily GROUP BY model ORDER BY total_inputs DESC
  `).all();

  return { ...totals, daily, daily_by_kind: dailyByKind(null), by_model: byModel };
}

/**
 * The last 30 days per kind: their inputs are texts, images, questions or extractions,
 * which the dashboard charts apart rather than adding up. For one key, or all of them.
 */
function dailyByKind(keyId: number | null) {
  return db.query<{
    date: string; kind: string; requests: number; total_inputs: number;
    cache_hits: number; upstream_count: number; cost_usd: number;
  }, [number | null, number | null]>(`
    SELECT day AS date, kind, SUM(requests) AS requests, SUM(inputs) AS total_inputs, SUM(cache_hits) AS cache_hits,
           SUM(upstream_count) AS upstream_count, SUM(cost_usd) AS cost_usd
    FROM usage_daily
    WHERE (?1 IS NULL OR key_id = ?2) AND day >= date('now', '-29 days')
    GROUP BY day, kind ORDER BY day DESC, kind
  `).all(keyId, keyId);
}

// --- Router ---

export async function handleAdmin(req: Request, path: string): Promise<Response> {
  if (!checkAdmin(req)) return json({ error: "Unauthorized" }, 401);

  const method = req.method;

  if (method === "GET" && path === "/admin/stats") {
    return json({
      global: globalStats(),
      cache: cacheStats(),
      upstream_configured: upstreamConfigured(),
      runners: runnerStatus(),
      database: {
        ...databaseSize(),
        request_retention_days: maintenanceOptions.requestRetentionDays || null,
        cache_max_entries: maintenanceOptions.cacheMaxEntries || null,
      },
    });
  }

  if (method === "POST" && path === "/admin/maintenance") {
    return json(await runMaintenance());
  }

  if (method === "POST" && path === "/admin/vacuum") {
    return json(vacuum());
  }

  if (method === "GET" && path === "/admin/cache") {
    return json(cacheStats());
  }

  if (method === "DELETE" && path === "/admin/cache") {
    // ?model=<id> deletes one model's entries (all dimension variants); no query flushes everything.
    const model = new URL(req.url).searchParams.get("model");
    const deleted = db.transaction(() => {
      let n = 0;
      if (model === null) db.run("DELETE FROM cache_hits");
      for (const table of CACHE_TABLES) {
        if (model === null) {
          n += deleteCount(`DELETE FROM ${table}`);
        } else {
          db.run(`DELETE FROM cache_hits WHERE cache_key IN (SELECT cache_key FROM ${table} WHERE model = ?)`, [model]);
          n += deleteCount(`DELETE FROM ${table} WHERE model = ?`, [model]);
        }
      }
      return n;
    })();
    return json({ deleted });
  }

  if (method === "POST" && path === "/admin/cache/delete") {
    const body = await req.json().catch(() => null) as { keys?: unknown } | null;
    const keys = body?.keys;
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every(k => typeof k === "string")) {
      return json({ error: "keys must be a non-empty array of cache key strings" }, 400);
    }
    const deleted = db.transaction(() => {
      let n = 0;
      for (let i = 0; i < keys.length; i += 500) {
        const chunk = keys.slice(i, i + 500) as string[];
        const marks = chunk.map(() => "?").join(", ");
        db.run(`DELETE FROM cache_hits WHERE cache_key IN (${marks})`, chunk);
        for (const table of CACHE_TABLES) n += deleteCount(`DELETE FROM ${table} WHERE cache_key IN (${marks})`, chunk);
      }
      return n;
    })();
    return json({ deleted });
  }

  if (method === "GET" && path === "/admin/tokens") {
    return json(listTokens());
  }

  if (method === "POST" && path === "/admin/tokens") {
    const body = await req.json() as { name?: string; budget_usd?: number };
    if (!body.name) return json({ error: "name is required" }, 400);
    return json(createToken(body.name, body.budget_usd), 201);
  }

  const tokenMatch = path.match(/^\/admin\/tokens\/(\d+)$/);
  if (tokenMatch) {
    const id = parseInt(tokenMatch[1]!);

    if ((method === "PATCH" || method === "DELETE") && isManaged(id)) {
      return json({ error: "This key is managed by MANAGED_KEYS_FILE; change it there and restart" }, 409);
    }

    if (method === "GET") {
      const t = getToken(id);
      return t ? json(t) : json({ error: "Not found" }, 404);
    }

    if (method === "PATCH") {
      const body = await req.json() as { name?: string; enabled?: boolean; budget_usd?: number | null };
      updateToken(id, body);
      const t = getToken(id);
      return t ? json(t) : json({ error: "Not found" }, 404);
    }

    if (method === "DELETE") {
      deleteToken(id);
      return json({ ok: true });
    }
  }

  return json({ error: "Not found" }, 404);
}
