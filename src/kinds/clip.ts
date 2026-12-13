import { createHash } from "crypto";
import { extractBearer, lookupApiKey } from "../auth";
import { cacheKey, getCachedMany, putCachedMany, vectorJson, JSON_HEADERS } from "../cache";
import { Engine, logRequest } from "../engine";
import { candidateRunners, hasRunners, markRunnerDown } from "../runners";
import { vectorProblem } from "../vectors";
import { upstreamMessage } from "../upstream";

type ClipEntry = {
  textual?: { modelName: string; options?: Record<string, unknown> };
  visual?: { modelName: string; options?: Record<string, unknown> };
};

type Entries = { clip?: ClipEntry } & Record<string, unknown>;

/** Per-attempt runner timeout; mutable so tests can shorten it. */
export const runnerOptions = { timeoutMs: 30_000 };

/** The runner answered with a usable 2xx reply. */
type RunnerReply = { body: Record<string, unknown>; status: number };

/** A failure the client should see, after failover was tried where it makes sense. */
class RunnerError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

/**
 * POST the form to the healthy runners in turn. A runner that is unreachable,
 * times out, answers 5xx or answers 2xx with something unusable is marked down
 * and the next one is tried; a 4xx is the request's fault and is returned as is.
 */
async function callRunners(
  form: FormData,
  accept: (body: Record<string, unknown>) => string | null,
): Promise<RunnerReply> {
  const runners = candidateRunners();
  if (runners.length === 0) throw new RunnerError("No healthy immich runners available", 503);

  let last: RunnerError | null = null;
  for (const url of runners) {
    let res: Response;
    try {
      res = await fetch(`${url}/predict`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(runnerOptions.timeoutMs),
      });
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError";
      last = new RunnerError(timedOut ? `Runner ${url} timed out` : `Runner ${url} unreachable: ${(e as Error).message}`, timedOut ? 504 : 502);
      console.error(`${last.message}; marking it down`);
      markRunnerDown(url);
      continue;
    }

    const text = await res.text().catch(() => "");
    if (res.status >= 400 && res.status < 500) {
      throw new RunnerError(`Runner rejected the request (${res.status}): ${upstreamMessage(text)}`, 400);
    }

    let problem: string | null;
    let body: Record<string, unknown> | null = null;
    if (!res.ok) {
      problem = `error ${res.status}: ${upstreamMessage(text)}`;
    } else {
      try {
        body = JSON.parse(text);
        problem = typeof body === "object" && body !== null ? accept(body) : "reply is not a JSON object";
      } catch {
        problem = "reply is not JSON";
      }
    }
    if (!problem) return { body: body!, status: res.status };

    last = new RunnerError(`Runner ${url} ${problem}`, 502);
    console.error(`${last.message}; marking it down`);
    markRunnerDown(url);
  }
  throw last!;
}

/** Runner replies carry the vector as an array or as a JSON string of one. */
function clipVector(body: Record<string, unknown>): unknown {
  const clip = body.clip;
  if (typeof clip !== "string") return clip;
  try {
    return JSON.parse(clip);
  } catch {
    return clip;
  }
}

/** A CLIP vector; `reply` is the runner's full reply when it was fetched rather than cached. */
type ClipValue = { vector: Float32Array; tokens: number; reply?: RunnerReply };

const engine = new Engine<ClipValue>();

export async function handleMlPredict(req: Request): Promise<Response> {
  const rawKey = extractBearer(req);
  if (!rawKey) return jsonErr("Missing Authorization header", 401);
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return jsonErr("Invalid or disabled API key", 401);

  if (!hasRunners()) return jsonErr("No IMMICH_ML_URLS configured", 503);

  let form: FormData;
  try {
    form = await req.formData() as FormData;
  } catch {
    return jsonErr("Expected multipart/form-data body", 400);
  }

  const entriesRaw = form.get("entries");
  if (typeof entriesRaw !== "string") return jsonErr("Missing entries field", 400);

  let entries: Entries;
  try {
    entries = JSON.parse(entriesRaw);
  } catch {
    return jsonErr("entries is not valid JSON", 400);
  }
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return jsonErr("entries must be a JSON object", 400);
  }

  // Rebuild the form for forwarding (the original body has been consumed).
  const upstream = new FormData();
  for (const [k, v] of form.entries()) upstream.append(k, v);

  const tasks = Object.keys(entries);
  const clip = entries.clip;
  const isClipOnly = tasks.length === 1 && clip && (clip.textual || clip.visual);

  // Other tasks (e.g. facial recognition) are passed through uncached.
  if (!isClipOnly) {
    try {
      const reply = await callRunners(upstream, () => null);
      logRequest(apiKey.id, "clip", `immich:${tasks.join("+") || "none"}`, 1, 0, 1);
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: JSON_HEADERS });
    } catch (e) {
      if (!(e instanceof RunnerError)) throw e;
      return jsonErr(e.message, e.status);
    }
  }

  const isTextual = !!clip!.textual;
  const modelName = (clip!.textual ?? clip!.visual)?.modelName;
  if (typeof modelName !== "string" || !modelName) return jsonErr("clip entry is missing modelName", 400);

  // Derive cache key from model name + raw input content
  let key: string;
  if (isTextual) {
    const text = form.get("text");
    if (typeof text !== "string") return jsonErr("Missing text field for textual clip", 400);
    key = cacheKey(modelName, text);
  } else {
    const image = form.get("image");
    if (!(image instanceof File)) return jsonErr("Missing image field for visual clip", 400);
    const bytes = new Uint8Array(await image.arrayBuffer());
    key = createHash("sha256")
      .update(modelName + "\x00image\x00")
      .update(bytes)
      .digest("hex");
  }

  // Runners are free, so there is no budget to check; concurrent requests for the
  // same input still share one runner call.
  let outcome;
  try {
    outcome = await engine.run({
      keyId: apiKey.id,
      budgetUsd: null,
      kind: "clip",
      model: modelName,
      keys: [key],
      cached: getCachedMany([key]),
      isFailure: err => err instanceof RunnerError,
      failure: message => new RunnerError(message, 502),
      fetch: async ([k]) => {
        const reply = await callRunners(upstream, body => {
          const problem = vectorProblem(clipVector(body));
          return problem && `returned an unusable clip embedding: ${problem}`;
        });
        const vector = Float32Array.from(clipVector(reply.body) as number[]);
        putCachedMany([{ key: k!, model: modelName, kind: "clip", vector, tokens: 0 }]);
        return { values: new Map([[k!, { vector, tokens: 0, reply }]]), tokens: 0, costUsd: 0 };
      },
    });
  } catch (e) {
    if (!(e instanceof RunnerError)) throw e;
    return jsonErr(e.message, e.status);
  }
  if (outcome.failure) {
    const e = outcome.failure as RunnerError;
    return jsonErr(e.message, e.status);
  }

  const value = outcome.values.get(key)!;
  // A fetched reply is returned whole (it includes imageHeight/imageWidth for visual
  // requests); a cached entry has only the embedding.
  if (value.reply) return new Response(JSON.stringify(value.reply.body), { headers: JSON_HEADERS });
  return new Response(`{"clip":${vectorJson(value.vector)}}`, { headers: JSON_HEADERS });
}

function jsonErr(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}
