// OpenRouter client: the shared POST with timeouts, retries and error mapping,
// and the embeddings call. Everything it returns has been validated.
import { vectorProblem } from "./vectors";

const OPENROUTER_API = "https://openrouter.ai/api";

/** Tunables; mutable so tests can shorten them. */
export const upstreamOptions = {
  timeoutMs: parseInt(process.env.OPENROUTER_TIMEOUT_MS ?? "60000"),
  retries: 2,          // extra attempts after the first, for transient failures only
  backoffMs: 250,      // first retry delay; quadruples each time
};

export function upstreamConfigured(): boolean {
  return !!process.env.OPENROUTER_API_KEY;
}

export type UpstreamResult = {
  embeddings: number[][];
  tokens: number;
  cost_usd: number;
};

import type { ErrorType } from "./errors";

/** A failed upstream call, already mapped to what the client should see. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly status = 502,
    public readonly type: ErrorType = "upstream_error",
    public readonly code: string | null = "upstream_error",
    public readonly retryAfter: string | null = null,
    /** Worth trying again: network errors, timeouts and 5xx. */
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

/** Pull a short human-readable message out of an upstream error body. */
export function upstreamMessage(text: string): string {
  try {
    const j = JSON.parse(text);
    const m = j?.error?.message ?? j?.message ?? j?.error;
    if (typeof m === "string" && m.trim()) return trim(m);
  } catch {}
  if (/^\s*</.test(text)) return "(HTML error page)";
  return trim(text) || "(empty body)";
}

function trim(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 300 ? one.slice(0, 300) + "…" : one;
}

/**
 * Map an OpenRouter failure status to the client-facing error:
 * the caller's fault → 400, rate limits → 429, the proxy's own account → 503,
 * anything else upstream → 502.
 */
export function mapUpstreamStatus(status: number, message: string, retryAfter: string | null = null): UpstreamError {
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return new UpstreamError(`OpenRouter rejected the request: ${message}`, 400, "invalid_request_error", "upstream_rejected_request");
  }
  if (status === 429) {
    return new UpstreamError(`OpenRouter rate limit: ${message}`, 429, "rate_limit_error", "upstream_rate_limited", retryAfter);
  }
  if (status === 402) {
    return new UpstreamError(`The proxy's OpenRouter credits are exhausted: ${message}`, 503, "insufficient_quota", "upstream_credits_exhausted");
  }
  if (status === 401 || status === 403) {
    return new UpstreamError(`OpenRouter rejected the proxy's credentials: ${message}`, 503, "upstream_error", "upstream_auth_failed");
  }
  return new UpstreamError(`OpenRouter error ${status}: ${message}`, 502, "upstream_error", "upstream_error", null, status >= 500);
}

/** Run `call`, retrying transient failures with exponential backoff. */
async function withRetries<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof UpstreamError) || !err.retryable || attempt >= upstreamOptions.retries) throw err;
      console.warn(`OpenRouter attempt ${attempt + 1} failed, retrying: ${err.message}`);
      await Bun.sleep(upstreamOptions.backoffMs * 4 ** attempt);
    }
  }
}

/** A successful OpenRouter reply: its JSON body, and the cost from the x-openrouter-cost header. */
export type OpenRouterReply = { body: any; headerCost: number };

/**
 * POST `payload` to an OpenRouter API path (e.g. "/v1/embeddings"), retrying
 * transient failures. `hasResult` says whether a 200 body carries a result:
 * OpenRouter may report a failure inside a 200 response.
 */
export function postOpenRouter(
  path: string, payload: unknown, hasResult: (body: any) => boolean, headers: Record<string, string> = {},
): Promise<OpenRouterReply> {
  return withRetries(() => postOnce(path, payload, hasResult, headers));
}

async function postOnce(
  path: string, payload: unknown, hasResult: (body: any) => boolean, extraHeaders: Record<string, string>,
): Promise<OpenRouterReply> {
  const signal = AbortSignal.timeout(upstreamOptions.timeoutMs);
  let res: Response;
  try {
    res = await fetch(OPENROUTER_API + path, {
      signal,
      method: "POST",
      headers: {
        ...extraHeaders,
        "Content-Type": "application/json",
        "Authorization": `Bearer ${process.env.OPENROUTER_API_KEY ?? ""}`,
        // OpenRouter's app attribution: optional, and only this deployment knows its URL.
        "X-Title": "inference-cache",
        ...(process.env.OPENROUTER_APP_URL ? { "HTTP-Referer": process.env.OPENROUTER_APP_URL } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw networkError(err);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw mapUpstreamStatus(res.status, upstreamMessage(text), res.headers.get("retry-after"));
  }

  // OpenRouter reports cost in the body under usage.cost (USD) and as the x-openrouter-cost header.
  const headerCost = parseFloat(res.headers.get("x-openrouter-cost") ?? "0") || 0;

  let body: any;
  try {
    body = await res.json();
  } catch (err) {
    if (signal.aborted) throw networkError(err);
    throw new UpstreamError("OpenRouter returned a non-JSON response");
  }

  if (body?.error && !hasResult(body)) {
    const code = Number(body.error.code);
    throw mapUpstreamStatus(Number.isInteger(code) ? code : 502, upstreamMessage(JSON.stringify(body)));
  }
  return { body, headerCost };
}

export type EmbeddingOptions = { dimensions?: number };

/** Embed `inputs` with `model`: one validated vector per input, in order. */
export async function fetchEmbeddings(model: string, inputs: string[], opts: EmbeddingOptions = {}): Promise<UpstreamResult> {
  const { body, headerCost } = await postOpenRouter(
    "/v1/embeddings",
    { model, input: inputs, ...(opts.dimensions !== undefined ? { dimensions: opts.dimensions } : {}) },
    body => Array.isArray(body?.data),
  );
  const cost_usd = body?.usage?.cost ?? headerCost;
  const tokens = body?.usage?.total_tokens ?? 0;
  return { embeddings: parseData(body?.data, inputs.length, opts.dimensions), tokens, cost_usd };
}

function networkError(err: unknown): UpstreamError {
  if ((err as Error)?.name === "TimeoutError") {
    return new UpstreamError(
      `OpenRouter did not respond within ${upstreamOptions.timeoutMs / 1000} s`,
      504, "upstream_error", "upstream_timeout", null, true,
    );
  }
  return new UpstreamError(`OpenRouter unreachable: ${(err as Error)?.message}`, 502, "upstream_error", "upstream_error", null, true);
}

/** Check the data array: one valid vector per input, indexed 0..n-1, all the same length. */
function parseData(data: unknown, count: number, dimensions?: number): number[][] {
  if (!Array.isArray(data)) throw new UpstreamError("OpenRouter response has no data array");
  if (data.length !== count) {
    throw new UpstreamError(`OpenRouter returned ${data.length} embeddings for ${count} inputs`);
  }
  const out: number[][] = new Array(count);
  let dim: number | undefined = dimensions;
  for (const item of data) {
    const index = item?.index;
    if (!Number.isInteger(index) || index < 0 || index >= count || out[index] !== undefined) {
      throw new UpstreamError(`OpenRouter returned an invalid or duplicate index: ${JSON.stringify(index)}`);
    }
    const problem = vectorProblem(item.embedding, dim);
    if (problem) throw new UpstreamError(`OpenRouter returned a malformed embedding at index ${index}: ${problem}`);
    out[index] = item.embedding as number[];
    dim = out[index].length;
  }
  return out;
}
