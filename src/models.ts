import { apiError } from "./errors";

/**
 * GET /v1/models: OpenRouter's model list, for clients that look up what they can call.
 * With a query string (such as ?output_modalities=decisions) it is OpenRouter's answer to
 * that query. Without one it is the models this proxy serves: OpenRouter's embedding
 * models, its decision and extraction models (each entry's `endpoints` names its API,
 * at the same path here), and the bare OpenAI embedding names the proxy accepts.
 * Answers are kept for an hour; when OpenRouter can't be reached, the last one is served.
 */

const MODELS_URL = "https://openrouter.ai/api/v1/models";
const TTL_MS = 60 * 60 * 1000;
/** The route needs no key, so the number of distinct queries kept is bounded. */
const MAX_LISTINGS = 32;

/** Bare names the embeddings route maps onto openai/…, which OpenRouter doesn't list. */
const OPENAI_ALIASES = ["text-embedding-ada-002", "text-embedding-3-small", "text-embedding-3-large"];

type Listing = { body: { data: Record<string, unknown>[] } & Record<string, unknown>; at: number };
const listings = new Map<string, Listing>();

/** For tests. */
export function clearModelListings(): void {
  listings.clear();
}

/** OpenRouter refused the query itself (an unknown filter value, say): passed back as it is. */
class Rejected extends Error {
  constructor(readonly status: number, readonly text: string) { super(`OpenRouter refused the query with ${status}`); }
}

async function fetchListing(query: string): Promise<Listing["body"]> {
  const res = await fetch(MODELS_URL + query, { signal: AbortSignal.timeout(10_000) });
  if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new Rejected(res.status, await res.text());
  if (!res.ok) throw new Error(`OpenRouter's model list answered ${res.status}`);
  const body = await res.json() as Listing["body"];
  if (!Array.isArray(body?.data)) throw new Error("OpenRouter's model list has no data array");
  return body;
}

/** A listing from the cache, refreshed when older than the TTL; a stale one if OpenRouter fails. */
async function listing(query: string): Promise<Listing["body"]> {
  const kept = listings.get(query);
  if (kept && Date.now() - kept.at < TTL_MS) return kept.body;
  try {
    const body = await fetchListing(query);
    listings.delete(query);
    listings.set(query, { body, at: Date.now() });
    if (listings.size > MAX_LISTINGS) listings.delete(listings.keys().next().value!);
    return body;
  } catch (e) {
    if (kept && !(e instanceof Rejected)) return kept.body;
    throw e;
  }
}

async function servedModels(): Promise<Listing["body"]> {
  const [embeddings, decisions] = await Promise.all([
    listing("?output_modalities=embeddings"),
    listing("?output_modalities=decisions"),
  ]);
  const data = [
    ...embeddings.data,
    ...decisions.data,
    ...OPENAI_ALIASES.map(id => ({ id, object: "model", name: `OpenAI: ${id} (alias of openai/${id})` })),
  ];
  return { object: "list", data };
}

export async function handleModels(req: Request): Promise<Response> {
  const query = new URL(req.url).search;
  try {
    return Response.json(query ? await listing(query) : await servedModels());
  } catch (e) {
    if (e instanceof Rejected) {
      return new Response(e.text, { status: e.status, headers: { "Content-Type": "application/json" } });
    }
    console.error(`Model list unavailable: ${(e as Error).message}`);
    return apiError(502, "OpenRouter's model list is unavailable", "upstream_error", "upstream_error");
  }
}
