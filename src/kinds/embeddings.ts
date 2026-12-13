import { apiError } from "../errors";
import { extractBearer, lookupApiKey, estimateUpstreamCost } from "../auth";
import { fetchEmbeddings, upstreamConfigured, UpstreamError } from "../upstream";
import {
  cacheKey, keyModel, canonicalModel, getCachedMany, putCachedMany, parseEncodingFormat, renderEmbedding,
  JSON_HEADERS, type CachedEmbedding,
} from "../cache";
import { Engine, BudgetExceeded } from "../engine";

/** Same limit as the OpenAI API. */
export const MAX_INPUTS = 2048;

type Vector = { vector: Float32Array; tokens: number };

const engine = new Engine<Vector>();

/** Misses go upstream in chunks, a few at a time; mutable so tests can shrink them. */
export const embeddingOptions = { upstreamBatch: 256, concurrency: 4 };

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
  const text = new Map<string, string>(); // cache key -> input text
  keys.forEach((k, i) => text.set(k, inputs[i]!));

  let outcome;
  try {
    outcome = await engine.run({
      keyId: apiKey.id,
      budgetUsd: apiKey.budget_usd,
      kind: "embeddings",
      model,
      keys,
      cached,
      chunkSize: embeddingOptions.upstreamBatch,
      concurrency: embeddingOptions.concurrency,
      ready: () => upstreamConfigured() ? null : new UpstreamError("No OPENROUTER_API_KEY configured", 503, "upstream_error", null),
      estimateCostUsd: missKeys => estimateUpstreamCost(model, missKeys.map(k => text.get(k)!)),
      isFailure: err => err instanceof UpstreamError,
      failure: message => new UpstreamError(message),
      fetch: async (chunk) => {
        const upstream = await fetchEmbeddings(model, chunk.map(k => text.get(k)!), { dimensions: dims });
        // OpenRouter reports one token total per call; spread it evenly over the entries.
        const tokensEach = Math.ceil(upstream.tokens / chunk.length);
        // Stored and served as float32, so a vector reads the same fetched or cached.
        const values = new Map(chunk.map((k, j) => [k, { vector: Float32Array.from(upstream.embeddings[j]!), tokens: tokensEach }]));
        putCachedMany(chunk.map(k => ({ key: k, model, ...values.get(k)! })));
        return { values, tokens: upstream.tokens, costUsd: upstream.cost_usd };
      },
    });
  } catch (e) {
    if (e instanceof BudgetExceeded) return apiError(429, e.message, "insufficient_quota", "budget_exceeded");
    if (e instanceof UpstreamError) return apiError(e.status, e.message, e.type, e.code);
    throw e;
  }

  if (outcome.failure) {
    const e = outcome.failure as UpstreamError;
    console.error(`OpenRouter call failed (model ${model}, ${outcome.missing} inputs): ${e.status} ${e.message}`);
    const partial = outcome.fetched > 0
      ? ` (${outcome.fetched} of ${outcome.missing} new inputs were embedded and cached; retrying fetches only the rest)`
      : "";
    return apiError(e.status, e.message + partial, e.type, e.code, e.retryAfter ? { "Retry-After": e.retryAfter } : {});
  }

  // Every input is served by now; repeats of a fetched input count as hits.
  const results = keys.map((k, index) => ({ index, ...outcome.values.get(k)! }));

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
        "X-Cache-Hits": String(inputs.length - outcome.fetched),
        "X-Cache-Misses": String(outcome.fetched),
      },
    },
  );
}

