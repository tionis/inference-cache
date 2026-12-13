import { db } from "../db";
import { apiError } from "../errors";
import { extractBearer, lookupApiKey, checkBudget, reserveBudget, estimateUpstreamCost } from "../auth";
import { fetchEmbeddings, upstreamConfigured, UpstreamError, type UpstreamResult } from "../upstream";
import {
  cacheKey, keyModel, canonicalModel, getCachedMany, putCachedMany, parseEncodingFormat, renderEmbedding,
  JSON_HEADERS, type CachedEmbedding,
} from "../cache";

/** Same limit as the OpenAI API. */
export const MAX_INPUTS = 2048;

type Fetched = { vector: Float32Array; tokens: number };

/**
 * Upstream fetches in progress, by cache key. A request that misses on a key
 * another request is already fetching waits for that result instead of paying
 * for its own call. Entries are removed as soon as they settle.
 */
const inflight = new Map<string, Promise<Fetched>>();

/** Misses go upstream in chunks, a few at a time; mutable so tests can shrink them. */
export const embeddingOptions = { upstreamBatch: 256, concurrency: 4 };

/**
 * Run `task` over `items` with at most `limit` in flight. After the first failure
 * no new tasks start; running ones finish (their results are kept) and the first
 * error is rethrown.
 */
async function runLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { err: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!;
      try {
        await task(item);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { err: unknown }).err;
}

function normalizeInput(input: unknown): string[] {
  if (typeof input === "string") return [input];
  if (Array.isArray(input) && input.every(x => typeof x === "string")) return input;
  throw new Error("input must be a string or an array of strings (token arrays are not supported)");
}

/**
 * Before aliases were canonicalised, vectors were cached under the bare model name.
 * For inputs that miss under the canonical key, look for such an entry and copy it
 * to the canonical key, so nothing has to be fetched (and paid for) again.
 */
function adoptLegacyEntries(
  keys: string[], inputs: string[], legacyKeyModel: string, model: string, cached: Map<string, CachedEmbedding>,
) {
  const misses = keys.map((k, i) => [k, i] as const).filter(([k]) => !cached.has(k));
  if (misses.length === 0) return;
  const legacyKeys = misses.map(([, i]) => cacheKey(legacyKeyModel, inputs[i]!));
  const legacy = getCachedMany(legacyKeys);
  if (legacy.size === 0) return;
  const adopted: { key: string; model: string; vector: Float32Array; tokens: number }[] = [];
  misses.forEach(([k], j) => {
    const entry = legacy.get(legacyKeys[j]!);
    if (entry && !cached.has(k)) {
      cached.set(k, entry);
      adopted.push({ key: k, model, vector: entry.vector, tokens: entry.tokens });
    }
  });
  putCachedMany(adopted);
}

export async function handleEmbeddings(req: Request): Promise<Response> {
  // Auth
  const rawKey = extractBearer(req);
  if (!rawKey) return apiError(401, "Missing Authorization header");
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return apiError(401, "Invalid or disabled API key");

  let body: { model?: unknown; input?: unknown; encoding_format?: unknown; dimensions?: unknown };
  try {
    body = await req.json() as typeof body;
  } catch {
    return apiError(400, "Invalid JSON body");
  }

  const requestedModel = body.model;
  if (typeof requestedModel !== "string" || !requestedModel || requestedModel.includes("\x00")) {
    return apiError(400, "model is required");
  }
  // Bare OpenAI names are served (and cached) under their openai/ ID.
  const model = canonicalModel(requestedModel);

  const dimensions = body.dimensions ?? undefined;
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || (dimensions as number) < 1 || (dimensions as number) > 65536)) {
    return apiError(400, "dimensions must be a positive integer");
  }
  const dims = dimensions as number | undefined;

  let inputs: string[];
  try {
    inputs = normalizeInput(body.input);
  } catch (e: any) {
    return apiError(400, e.message);
  }
  if (inputs.length === 0) return apiError(400, "input must not be empty");
  if (inputs.length > MAX_INPUTS) {
    return apiError(400, `input must contain at most ${MAX_INPUTS} items — split larger batches`);
  }

  const format = parseEncodingFormat(body.encoding_format);
  if (!format) return apiError(400, 'encoding_format must be "float" or "base64"');

  // One vector per distinct input; repeated inputs are looked up and fetched once.
  const keys = inputs.map(input => cacheKey(keyModel(model, dims), input));
  const cached = getCachedMany(keys);
  if (requestedModel !== model) adoptLegacyEntries(keys, inputs, keyModel(requestedModel, dims), model, cached);
  const missing = new Map<string, string>(); // cache key -> input text, first-occurrence order
  keys.forEach((k, i) => { if (!cached.has(k) && !missing.has(k)) missing.set(k, inputs[i]!); });

  // Misses another request is already fetching are joined; the rest are ours to fetch.
  const joined = new Map<string, Promise<Fetched>>();
  const own = new Map<string, string>();
  for (const [k, text] of missing) {
    const pending = inflight.get(k);
    if (pending) joined.set(k, pending);
    else own.set(k, text);
  }

  // Budget check — only matters if this request has to pay for upstream calls.
  // Calls still in flight count with their estimated cost until they are logged.
  let releaseBudget = () => {};
  if (own.size > 0) {
    const budget = checkBudget(apiKey.id, apiKey.budget_usd);
    if (!budget.ok) {
      const reserved = budget.reserved > 0 ? `, ~$${budget.reserved.toFixed(6)} more for requests in progress` : "";
      return apiError(
        429,
        `Upstream budget exceeded ($${budget.spent.toFixed(6)} spent${reserved} / $${apiKey.budget_usd!.toFixed(2)} limit). ` +
        `Cached inputs are still served — retry with already-cached content.`,
        "insufficient_quota",
        "budget_exceeded",
      );
    }
    if (!upstreamConfigured()) return apiError(503, "No OPENROUTER_API_KEY configured");
    if (apiKey.budget_usd !== null) {
      releaseBudget = reserveBudget(apiKey.id, estimateUpstreamCost(model, own.values()));
    }
  }

  // Claim our keys before the first await, so concurrent requests join instead of refetching.
  const claims = new Map<string, ReturnType<typeof Promise.withResolvers<Fetched>>>();
  for (const k of own.keys()) {
    const claim = Promise.withResolvers<Fetched>();
    claim.promise.catch(() => {}); // a claim nobody joined must not become an unhandled rejection
    inflight.set(k, claim.promise);
    claims.set(k, claim);
  }

  const fetched = new Map<string, Fetched>();   // fetched by this request (paid for here)
  const shared = new Map<string, Fetched>();    // fetched by a concurrent request
  let upstream_tokens = 0;
  let cost_usd = 0;
  let failure: UpstreamError | null = null;

  const joinedDone = Promise.allSettled([...joined].map(async ([k, pending]) => {
    try {
      shared.set(k, await pending);
    } catch (e) {
      failure ??= e instanceof UpstreamError ? e : new UpstreamError("A concurrent upstream call for this input failed");
    }
  }));

  // Each chunk is cached and its cost counted as soon as it returns, and the request
  // is logged even if a later chunk fails, so nothing paid for is lost.
  try {
    const missKeys = [...own.keys()];
    const chunks: string[][] = [];
    for (let i = 0; i < missKeys.length; i += embeddingOptions.upstreamBatch) {
      chunks.push(missKeys.slice(i, i + embeddingOptions.upstreamBatch));
    }
    await runLimited(chunks, embeddingOptions.concurrency, async (chunk) => {
      const upstream: UpstreamResult = await fetchEmbeddings(model, chunk.map(k => own.get(k)!), { dimensions: dims });
      upstream_tokens += upstream.tokens;
      cost_usd += upstream.cost_usd;
      // Distribute tokens evenly per cached entry (OpenRouter gives aggregate total)
      const tokensEach = Math.ceil(upstream.tokens / chunk.length);
      chunk.forEach((k, j) => {
        // Stored and served as float32, so a vector reads the same fetched or cached.
        fetched.set(k, { vector: Float32Array.from(upstream.embeddings[j]!), tokens: tokensEach });
      });
      putCachedMany(chunk.map(k => ({ key: k, model, vector: fetched.get(k)!.vector, tokens: tokensEach })));
      for (const k of chunk) {
        claims.get(k)!.resolve(fetched.get(k)!);
        claims.delete(k);
        inflight.delete(k);
      }
    });
    await joinedDone;
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    failure ??= e;
  } finally {
    // Release claims that were never fulfilled (failed or never started).
    const reason = failure ?? new UpstreamError("The upstream call for this input was abandoned");
    for (const [k, claim] of claims) {
      claim.reject(reason);
      inflight.delete(k);
    }
    // Always log — cache hits included so we can track ratios over time. Inputs served
    // from the cache or a concurrent request's fetch are hits; failed ones count as neither.
    const served = keys.filter(k => cached.has(k) || fetched.has(k) || shared.has(k)).length;
    const hits = served - fetched.size;
    try {
      db.run(
        `INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [apiKey.id, model, inputs.length, hits, fetched.size, upstream_tokens, cost_usd]
      );
    } finally {
      // The actual cost is logged now (in the same tick), so the estimate can go.
      releaseBudget();
    }
  }

  await joinedDone;
  if (failure) {
    const e: UpstreamError = failure;
    console.error(`OpenRouter call failed (model ${model}, ${missing.size} inputs): ${e.status} ${e.message}`);
    const partial = fetched.size > 0
      ? ` (${fetched.size} of ${missing.size} new inputs were embedded and cached; retrying fetches only the rest)`
      : "";
    return apiError(e.status, e.message + partial, e.type, e.code, e.retryAfter ? { "Retry-After": e.retryAfter } : {});
  }

  // Every input is either cached or fetched by now; repeats of a fetched input count as hits.
  const results = keys.map((k, index) => {
    const hit = cached.get(k);
    if (hit) return { index, vector: hit.vector, tokens: hit.tokens };
    const f = fetched.get(k) ?? shared.get(k)!;
    return { index, vector: f.vector, tokens: f.tokens };
  });

  const totalTokens = results.reduce((s, r) => s + r.tokens, 0);

  // Built as a string so each vector is rendered once, straight into the response.
  const data = results.map(r =>
    `{"object":"embedding","index":${r.index},"embedding":${renderEmbedding(r.vector, format)}}`
  );
  return new Response(
    `{"object":"list","data":[${data.join(",")}],"model":${JSON.stringify(requestedModel)},` +
    `"usage":{"prompt_tokens":${totalTokens},"total_tokens":${totalTokens}}}`,
    {
      headers: {
        ...JSON_HEADERS,
        // Inputs served without an upstream call by this request, and those that needed one.
        "X-Cache-Hits": String(inputs.length - fetched.size),
        "X-Cache-Misses": String(fetched.size),
      },
    },
  );
}

