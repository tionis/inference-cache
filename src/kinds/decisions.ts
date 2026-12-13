// Decision models (TypeSafe's Jev and others) through OpenRouter's Decisions API,
// POST /api/alpha/decisions: a client sends a state and typed questions about it, and
// gets one answer per question. Questions are answered independently, so each is
// cached on its own, keyed by the model, everything in the request that can change
// the answer, and the question itself (not its ID). A request whose questions are
// partly cached sends only the rest upstream.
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

export { canonicalJson };

/**
 * Questions per request. The proxy's own limit: all missing questions go upstream in
 * one call, and OpenRouter documents none.
 */
export const MAX_QUESTIONS = 256;

type Question = Record<string, unknown> & { type: string };
type Answer = Record<string, unknown> & { type: string };

/** An answer; its tokens are the upstream call's input tokens spread over its questions. */
type Cached = CachedResult<Answer>;

const engine = new Engine<Cached>();

/**
 * The cache key of one question: the model, a digest of the request's context (the
 * state, the assets and any field this proxy doesn't know, which might matter) and
 * the question's definition, without its ID.
 */
export function decisionKey(model: string, contextDigest: string, question: Question): string {
  return sha256(`decisions\x00${model}\x00${contextDigest}\x00${canonicalJson(question)}`);
}

export function contextDigest(body: Record<string, unknown>): string {
  const context: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k !== "model" && k !== "questions" && !ROUTING_FIELDS.has(k)) context[k] = v;
  }
  return sha256(canonicalJson(context));
}

const probabilities = (v: unknown) => isObject(v) && Object.values(v).every(finite);

/** Why an upstream answer can't be served for a question of `type`, or null if it can. */
export function answerProblem(answer: unknown, type: string): string | null {
  if (!isObject(answer) || typeof answer.type !== "string") return "is not an answer object";
  if (answer.type === "refusal") return null;
  if (answer.type !== type) return `is of type ${JSON.stringify(answer.type)}, not ${JSON.stringify(type)}`;
  switch (type) {
    case "noul":
      return finite(answer.noul) && (answer.noul as number) >= 0 && (answer.noul as number) <= 1
        ? null : "has no probability between 0 and 1";
    case "choice":
      return typeof answer.choice === "string" && probabilities(answer.probabilities) ? null : "has no choice and probabilities";
    case "score":
      return finite(answer.score) && probabilities(answer.probabilities) ? null : "has no score and probabilities";
    case "box": {
      const box = answer.box;
      return isObject(box) && ["top", "bottom", "left", "right"].every(side => finite(box[side])) ? null : "has no box";
    }
    default:
      return null; // a question type this proxy doesn't know yet: passed through as given
  }
}

/** Every string value in `value` at any depth; object keys are left out. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (isObject(value)) for (const v of Object.values(value)) strings(v, out);
  return out;
}

/**
 * The assets a request for `questions` about `state` refers to. OpenRouter reads an
 * asset's key written anywhere in a string of the state or of a question's
 * instructions or criteria (inside longer text too) as a reference, and rejects a
 * request with an asset nothing refers to; object keys never count.
 */
export function referencedAssets(assets: Record<string, unknown>, state: unknown, questions: Question[]): Record<string, unknown> {
  const texts = strings(state);
  for (const q of questions) strings([q.instructions, q.criteria], texts);
  return Object.fromEntries(Object.entries(assets).filter(([name]) => texts.some(t => t.includes(name))));
}

/** The reply to this request's own upstream call, the base of the response. */
type UpstreamCall = { reply: Record<string, unknown> };

/** One of the two APIs decision models are served under. */
type DecisionApi = {
  /** OpenRouter's path for it. */
  path: string;
  /** The model ID cache keys, statistics and stored entries use. */
  canonicalModel: (model: string) => string;
};

/** OpenRouter's Decisions API, POST /api/alpha/decisions. */
export function handleDecisions(req: Request): Promise<Response> {
  return serveDecisions(req, { path: "/alpha/decisions", canonicalModel: m => m });
}

/**
 * TypeSafe's System One API as OpenRouter serves it, POST /api/v1/systemone: the shape
 * TypeSafe's SDK speaks, with the same questions and answers. It takes TypeSafe's bare
 * model IDs, which OpenRouter maps onto its namespace (jev-1.14 → typesafe/jev-1.14,
 * jev-latest → ~typesafe/jev-latest); the cache does the same, so both APIs share it.
 */
export function handleSystemOne(req: Request): Promise<Response> {
  return serveDecisions(req, { path: "/v1/systemone", canonicalModel: systemOneModel });
}

export function systemOneModel(model: string): string {
  if (model.includes("/")) return model;
  return model.endsWith("-latest") ? `~typesafe/${model}` : `typesafe/${model}`;
}

async function serveDecisions(req: Request, api: DecisionApi): Promise<Response> {
  const rawKey = extractBearer(req);
  if (!rawKey) return openRouterError(401, "Missing Authorization header");
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return openRouterError(401, "Invalid or disabled API key");

  const read = await readJsonBody(req);
  if ("error" in read) return openRouterError(read.status, read.error);
  if (!isObject(read.body)) return openRouterError(400, "The body must be a JSON object");
  const body = read.body;

  const requested = body.model;
  if (typeof requested !== "string" || !requested || requested.includes("\x00")) return openRouterError(400, "model is required");
  // Upstream gets the model as sent; the cache and statistics use OpenRouter's ID.
  const model = api.canonicalModel(requested);
  if (body.state === undefined) return openRouterError(400, "state is required");
  const questions = body.questions;
  if (!isObject(questions) || Object.keys(questions).length === 0) {
    return openRouterError(400, "questions must be an object of questions by ID");
  }
  if (Object.keys(questions).length > MAX_QUESTIONS) {
    return openRouterError(400, `questions must hold at most ${MAX_QUESTIONS} questions — split larger requests`);
  }
  for (const [id, q] of Object.entries(questions)) {
    if (!isObject(q) || typeof q.type !== "string") {
      return openRouterError(400, `question ${JSON.stringify(id)} must be an object with a string type`);
    }
  }
  const ids = Object.keys(questions);
  const byId = questions as Record<string, Question>;

  const { lookup, store } = cachePolicy(req, model);

  const keyed = keyedByContent(body);
  const context = contextDigest(keyed);
  const keys = ids.map(id => decisionKey(model, context, (keyed.questions as Record<string, Question>)[id]!));
  const idOf = new Map<string, string>(); // cache key -> first question ID with it
  keys.forEach((k, i) => { if (!idOf.has(k)) idOf.set(k, ids[i]!); });

  const forward: Record<string, string> = {};
  const sessionHeader = req.headers.get("x-session-id");
  if (sessionHeader) forward["X-Session-Id"] = sessionHeader;

  let call: UpstreamCall | null = null;
  let outcome;
  try {
    outcome = await engine.run({
      keyId: apiKey.id,
      budgetUsd: apiKey.budget_usd,
      kind: "decisions",
      model,
      keys,
      cached: lookup ? getResults<Answer>(keys) : new Map(),
      ready: () => upstreamConfigured() ? null : new UpstreamError("No OPENROUTER_API_KEY configured", 503, "upstream_error", null),
      estimateCostUsd: miss => estimateUpstreamCost(model, [
        typeof body.state === "string" ? body.state : JSON.stringify(body.state),
        ...miss.map(k => JSON.stringify(byId[idOf.get(k)!])),
      ], assetTokens(body.assets)),
      isFailure: err => err instanceof UpstreamError,
      failure: message => new UpstreamError(message),
      fetch: async (miss) => {
        const sent = miss.map(k => idOf.get(k)!);
        const payload: Record<string, unknown> = { ...body, questions: Object.fromEntries(sent.map(id => [id, byId[id]])) };
        // OpenRouter rejects assets nothing in the request refers to. When only some
        // questions go, the assets only the others used are left out; the whole
        // request is forwarded as it came, so a client's own mistake still fails as it would.
        if (isObject(body.assets) && sent.length < new Set(keys).size) {
          const used = referencedAssets(body.assets, body.state, sent.map(id => byId[id]!));
          if (Object.keys(used).length > 0) payload.assets = used;
          else delete payload.assets;
        }
        const { body: reply, headerCost } = await postOpenRouter(api.path, payload, r => isObject(r?.answers), forward);
        const usage = isObject(reply?.usage) ? reply.usage : {};
        const inputTokens = finite(usage.input_tokens) ? usage.input_tokens as number : 0;
        const costUsd = finite(usage.cost) ? usage.cost as number : headerCost;
        call = { reply };

        const tokensEach = Math.ceil(inputTokens / sent.length);
        const snapshot = typeof reply?.model === "string" ? reply.model : null;
        const provider = typeof reply?.provider === "string" ? reply.provider : null;
        const answers = isObject(reply?.answers) ? reply.answers : {};
        const values = new Map<string, Cached>();
        for (const k of miss) {
          const id = idOf.get(k)!;
          const answer = answers[id];
          const problem = answerProblem(answer, byId[id]!.type);
          if (problem) {
            // Left out, so the engine reports it as a failure; the call's cost is still logged.
            console.error(`OpenRouter decision answer for ${JSON.stringify(id)} (model ${model}) ${problem}`);
            continue;
          }
          values.set(k, { result: answer as Answer, tokens: tokensEach, snapshot, provider });
        }
        // Refusals are served but not cached: asking again is cheap, and caching one would make it permanent.
        if (store) storeResults("decisions", model, [...values].filter(([, c]) => c.result.type !== "refusal"), { replace: !lookup });
        return { values, tokens: inputTokens, costUsd };
      },
    });
  } catch (e) {
    if (e instanceof BudgetExceeded) return openRouterError(429, e.message, "insufficient_quota", "budget_exceeded");
    if (e instanceof UpstreamError) return openRouterError(e.status, e.message, e.type, e.code);
    throw e;
  }

  // Answers joined from a concurrent request's call: that request may not have cached them.
  if (store && outcome.shared.size > 0) {
    storeResults("decisions", model, [...outcome.shared].filter(([, c]) => c.result.type !== "refusal"));
  }

  if (outcome.failure) {
    const e = outcome.failure as UpstreamError;
    console.error(`OpenRouter decisions call failed (model ${model}, ${outcome.missing} questions): ${e.status} ${e.message}`);
    const partial = outcome.fetched > 0
      ? ` (${outcome.fetched} of ${outcome.missing} new answers were cached; retrying asks only the rest)`
      : "";
    return openRouterError(e.status, e.message + partial, e.type, e.code, e.retryAfter ? { "Retry-After": e.retryAfter } : {});
  }

  const answers = Object.fromEntries(ids.map((id, i) => [id, outcome.values.get(keys[i]!)!.result]));
  const reply = (call as UpstreamCall | null)?.reply;
  const first = outcome.values.get(keys[0]!)!;
  // OpenRouter's reply as it came (fields this proxy doesn't know included), with the
  // answers under the request's own question IDs. When it didn't answer the whole
  // request, the id is our own and usage is what this request paid upstream.
  const whole = reply !== undefined && outcome.fetched === new Set(keys).size;
  const response = {
    ...reply,
    id: whole ? reply.id : cacheId("gen-dec-cache"),
    model: reply?.model ?? first.snapshot ?? model,
    provider: reply?.provider ?? first.provider ?? null,
    answers,
    usage: reply?.usage ?? { input_tokens: 0, output_tokens: 0, cost: 0 },
  };
  return new Response(JSON.stringify(response), {
    headers: {
      ...JSON_HEADERS,
      "X-Cache-Hits": String(ids.length - outcome.fetched),
      "X-Cache-Misses": String(outcome.fetched),
    },
  });
}
