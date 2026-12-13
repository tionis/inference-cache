// /v1/cache/* — cache hydration for clients that hash their inputs locally.
import { db } from "./db";
import { apiError } from "./errors";
import { extractBearer, lookupApiKey } from "./auth";
import type { ApiKey } from "./db";
import { getCachedMany, existingKeys, parseEncodingFormat, renderEmbedding, JSON_HEADERS } from "./cache";

/** Vectors are large (~18 KB each in a float response), so full lookups stay modest. */
export const MAX_LOOKUP_KEYS = 999;
/** Existence checks return only keys, so they can be much larger. */
export const MAX_CHECK_KEYS = 10_000;

type Parsed = { apiKey: ApiKey; keys: string[]; body: Record<string, unknown> } | Response;

async function parseKeysRequest(req: Request, max: number): Promise<Parsed> {
  const rawKey = extractBearer(req);
  if (!rawKey) return apiError(401, "Missing Authorization header");
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return apiError(401, "Invalid or disabled API key");

  let body: Record<string, unknown>;
  try {
    body = await req.json() as Record<string, unknown>;
  } catch {
    return apiError(400, "Invalid JSON body");
  }
  if (typeof body !== "object" || body === null) return apiError(400, "Body must be a JSON object");

  const keys = body.keys;
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every(k => typeof k === "string")) {
    return apiError(400, "keys must be a non-empty array of cache key strings");
  }
  if (keys.length > max) {
    return apiError(400, `keys must contain at most ${max} entries — split into smaller batches`);
  }
  return { apiKey, keys: keys as string[], body };
}

/** POST /v1/cache/lookup — cached vectors for the given keys. */
export async function handleCacheLookup(req: Request): Promise<Response> {
  const parsed = await parseKeysRequest(req, MAX_LOOKUP_KEYS);
  if (parsed instanceof Response) return parsed;
  const { apiKey, keys, body } = parsed;

  const format = parseEncodingFormat(body.encoding_format);
  if (!format) return apiError(400, 'encoding_format must be "float" or "base64"');

  const found = getCachedMany(keys);

  // Built as a string so each vector is rendered once, straight into the response.
  const hits: string[] = [];
  const misses: string[] = [];
  const seen = new Set<string>();
  const hitsByModel = new Map<string, number>();
  for (const key of keys) {
    const hit = found.get(key);
    if (!hit) {
      misses.push(key);
      continue;
    }
    hitsByModel.set(hit.model, (hitsByModel.get(hit.model) ?? 0) + 1);
    if (!seen.has(key)) {
      seen.add(key);
      hits.push(`${JSON.stringify(key)}:{"object":"embedding","embedding":${renderEmbedding(hit.vector, format)}}`);
    }
  }

  // Count served vectors against the key, per model, as cache hits. Misses are not
  // logged here: the client embeds them through /v1/embeddings, which logs them.
  for (const [model, n] of hitsByModel) {
    db.run(
      `INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd)
       VALUES (?, ?, ?, ?, 0, 0, 0)`,
      [apiKey.id, model, n, n],
    );
  }

  return new Response(`{"hits":{${hits.join(",")}},"misses":${JSON.stringify(misses)}}`, { headers: JSON_HEADERS });
}

/** POST /v1/cache/check — which keys are cached, without transferring vectors. */
export async function handleCacheCheck(req: Request): Promise<Response> {
  const parsed = await parseKeysRequest(req, MAX_CHECK_KEYS);
  if (parsed instanceof Response) return parsed;
  const exists = existingKeys(parsed.keys);
  const unique = [...new Set(parsed.keys)];
  return Response.json({
    cached: unique.filter(k => exists.has(k)),
    missing: unique.filter(k => !exists.has(k)),
  });
}
