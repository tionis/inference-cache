// Extraction models through OpenRouter's Extractions API, POST /api/alpha/extractions:
// a client sends a text (and/or images or documents) and named fields to pull out of
// it, and gets one answer per field. Unlike decision questions, fields are not
// documented as independent (some providers read them together, and a span of text
// can belong to only one field), so the whole reply is cached per request, keyed by
// the model and everything in the request but the routing fields.
import { openRouterError } from "../errors";
import { extractBearer, lookupApiKey, estimateUpstreamCost } from "../auth";
import { postOpenRouter, upstreamConfigured, UpstreamError } from "../upstream";
import { JSON_HEADERS } from "../cache";
import { Engine, BudgetExceeded } from "../engine";
import {
  isObject, finite, canonicalJson, sha256, ROUTING_FIELDS, cachePolicy, getResults, storeResults, cacheId, assetTokens,
  readJsonBody, keyedByContent,
  type CachedResult,
} from "../results-cache";

/** A reply without its id and usage, which belong to the call that produced it. */
type Reply = Record<string, unknown> & { answers: Record<string, unknown> };

const engine = new Engine<CachedResult<Reply>>();

export function extractionKey(model: string, body: Record<string, unknown>): string {
  const keyed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k !== "model" && !ROUTING_FIELDS.has(k)) keyed[k] = v;
  }
  return sha256(`extractions\x00${model}\x00${canonicalJson(keyed)}`);
}

/** Why a reply can't be served for `fields`, or null if it can. */
export function replyProblem(reply: unknown, fields: string[]): string | null {
  if (!isObject(reply) || !isObject(reply.answers)) return "has no answers";
  const answers = reply.answers;
  const bad = fields.find(f => !isObject(answers[f]) || typeof (answers[f] as Record<string, unknown>).type !== "string");
  return bad === undefined ? null : `has no answer for field ${JSON.stringify(bad)}`;
}

export async function handleExtractions(req: Request): Promise<Response> {
  const rawKey = extractBearer(req);
  if (!rawKey) return openRouterError(401, "Missing Authorization header");
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return openRouterError(401, "Invalid or disabled API key");

  const read = await readJsonBody(req);
  if ("error" in read) return openRouterError(read.status, read.error);
  if (!isObject(read.body)) return openRouterError(400, "The body must be a JSON object");
  const body = read.body;

  const model = body.model;
  if (typeof model !== "string" || !model || model.includes("\x00")) return openRouterError(400, "model is required");
  const fields = body.fields;
  if (!isObject(fields) || Object.keys(fields).length === 0) {
    return openRouterError(400, "fields must be an object of fields by name");
  }
  for (const [name, f] of Object.entries(fields)) {
    if (!isObject(f) || typeof f.type !== "string") {
      return openRouterError(400, `field ${JSON.stringify(name)} must be an object with a string type`);
    }
  }
  // Everything else (state, assets, reference_date, field options) is OpenRouter's to check.

  const { lookup, store } = cachePolicy(req, model);
  const key = extractionKey(model, keyedByContent(body));
  const forward: Record<string, string> = {};
  const sessionHeader = req.headers.get("x-session-id");
  if (sessionHeader) forward["X-Session-Id"] = sessionHeader;

  let reply: Record<string, unknown> | undefined;
  let outcome;
  try {
    outcome = await engine.run({
      keyId: apiKey.id,
      budgetUsd: apiKey.budget_usd,
      kind: "extractions",
      model,
      keys: [key],
      cached: lookup ? getResults<Reply>([key]) : new Map(),
      ready: () => upstreamConfigured() ? null : new UpstreamError("No OPENROUTER_API_KEY configured", 503, "upstream_error", null),
      estimateCostUsd: () => estimateUpstreamCost(model, [
        // OpenRouter takes only a string state here; anything else fails before costing anything.
        typeof body.state === "string" ? body.state : "",
        JSON.stringify(fields),
      ], assetTokens(body.assets)),
      isFailure: err => err instanceof UpstreamError,
      failure: message => new UpstreamError(message),
      fetch: async () => {
        const { body: got, headerCost } = await postOpenRouter("/alpha/extractions", body, r => isObject(r?.answers), forward);
        const usage = isObject(got?.usage) ? got.usage : {};
        const inputTokens = finite(usage.input_tokens) ? usage.input_tokens : 0;
        const costUsd = finite(usage.cost) ? usage.cost : headerCost;
        const problem = replyProblem(got, Object.keys(fields));
        if (problem) {
          // Nothing to serve or cache; the call's cost is still logged.
          console.error(`OpenRouter extraction reply (model ${model}) ${problem}`);
          return { values: new Map(), tokens: inputTokens, costUsd };
        }
        reply = got;
        const { id: _id, usage: _usage, ...result } = got;
        const cached: CachedResult<Reply> = {
          result: result as Reply,
          tokens: inputTokens,
          snapshot: typeof got.model === "string" ? got.model : null,
          provider: typeof got.provider === "string" ? got.provider : null,
        };
        if (store) storeResults("extractions", model, [[key, cached]], { replace: !lookup });
        return { values: new Map([[key, cached]]), tokens: inputTokens, costUsd };
      },
    });
  } catch (e) {
    if (e instanceof BudgetExceeded) return openRouterError(429, e.message, "insufficient_quota", "budget_exceeded");
    if (e instanceof UpstreamError) return openRouterError(e.status, e.message, e.type, e.code);
    throw e;
  }

  // A reply joined from a concurrent request's call: that request may not have cached it.
  if (store && outcome.shared.size > 0) storeResults("extractions", model, [...outcome.shared]);

  if (outcome.failure) {
    const e = outcome.failure as UpstreamError;
    console.error(`OpenRouter extractions call failed (model ${model}): ${e.status} ${e.message}`);
    return openRouterError(e.status, e.message, e.type, e.code, e.retryAfter ? { "Retry-After": e.retryAfter } : {});
  }

  // This request's own upstream reply as it came; otherwise the stored one (from this
  // or a concurrent request's call), with an id of our own and no usage paid here.
  const fetchedHere = outcome.fetched > 0 && reply !== undefined;
  const response = fetchedHere
    ? reply
    : { ...outcome.values.get(key)!.result, id: cacheId("gen-ext-cache"), usage: { input_tokens: 0, output_tokens: 0, cost: 0 } };
  return new Response(JSON.stringify(response), {
    headers: {
      ...JSON_HEADERS,
      "X-Cache-Hits": fetchedHere ? "0" : "1",
      "X-Cache-Misses": fetchedHere ? "1" : "0",
    },
  });
}
