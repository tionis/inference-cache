import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { handleExtractions, replyProblem } from "../src/kinds/extractions";
import { db } from "../src/db";
import { generateKey, hashKey } from "../src/auth";
import { resetDb } from "./setup";

// ── A fake OpenRouter Extractions API ─────────────────────────────────────────

type Sent = { url: string; body: any; headers: Headers };
let sent: Sent[] = [];
let reply: (body: any) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });

function defaultReply(body: any): Response {
  const answers = Object.fromEntries(Object.entries(body.fields).map(([name, f]: [string, any]) =>
    [name, { type: f.type, value: f.type === "number" ? 42 : "Ada", confidence: 0.9, source: "state", span: [0, 3] }]));
  return Response.json({
    id: "gen-ext-1-abc", model: "cloudflare/clairic", provider: "Cloudflare", answers, truncated: false,
    usage: { input_tokens: 655, output_tokens: 0, cost: 0.0000655, passes: 1 },
  });
}

beforeEach(() => {
  resetDb();
  sent = [];
  reply = defaultReply;
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(init.body as string), headers: new Headers(init.headers) });
    return reply(JSON.parse(init.body as string));
  };
});

function insertKey(budgetUsd: number | null = null): string {
  const raw = generateKey();
  db.run("INSERT INTO api_keys (key_hash, key_prefix, name, budget_usd) VALUES (?, 'p', 'k', ?)", [hashKey(raw), budgetUsd]);
  return raw;
}

function extract(key: string, body: object, headers: Record<string, string> = {}) {
  return handleExtractions(new Request("http://x/api/alpha/extractions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));
}

const base = {
  model: "cloudflare/clairic",
  state: "Ada Lovelace, 36, wrote the first program.",
  fields: { name: { type: "text" }, age: { type: "number", integer: true } },
};

const cachedCount = () => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM results_cache WHERE kind = 'extractions'").get()!.n;
const logged = () => db.query<{ kind: string; input_count: number; cache_hits: number; upstream_count: number; cost_usd: number }, []>(
  "SELECT kind, input_count, cache_hits, upstream_count, cost_usd FROM requests ORDER BY id").all();

describe("POST /api/alpha/extractions", () => {
  test("forwards the request as it came and returns OpenRouter's reply, caching it", async () => {
    const res = await extract(insertKey(), { ...base, user: "u" });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache-Misses")).toBe("1");
    const body = await res.json() as any;
    expect(body.id).toBe("gen-ext-1-abc");
    expect(body.usage.passes).toBe(1);
    expect(body.answers.age.value).toBe(42);
    expect(sent[0]!.url).toBe("https://openrouter.ai/api/alpha/extractions");
    expect(sent[0]!.body).toEqual({ ...base, user: "u" });
    expect(cachedCount()).toBe(1);
    expect(logged()).toEqual([{ kind: "extractions", input_count: 1, cache_hits: 0, upstream_count: 1, cost_usd: 0.0000655 }]);
  });

  test("serves a repeat from the cache with an id of its own and no usage", async () => {
    const key = insertKey();
    await extract(key, base);
    const res = await extract(key, { fields: base.fields, state: base.state, model: base.model, session_id: "other" });
    expect(sent).toHaveLength(1);
    expect(res.headers.get("X-Cache-Hits")).toBe("1");
    const body = await res.json() as any;
    expect(body.id).toMatch(/^gen-ext-cache-/);
    expect(body.usage).toEqual({ input_tokens: 0, output_tokens: 0, cost: 0 });
    expect(body).toMatchObject({ model: "cloudflare/clairic", provider: "Cloudflare", truncated: false });
    expect(body.answers.name.value).toBe("Ada");
    expect(logged()[1]).toMatchObject({ cache_hits: 1, upstream_count: 0, cost_usd: 0 });
  });

  test("any change but routing fields is a different request, fields included", async () => {
    const key = insertKey();
    await extract(key, base);
    await extract(key, { ...base, state: "Grace Hopper" });
    await extract(key, { ...base, fields: { name: base.fields.name } });
    await extract(key, { ...base, reference_date: "2026-01-01" });
    await extract(key, { ...base, model: "liquid/d1.2" });
    expect(sent).toHaveLength(5);
  });

  test("assets are keyed by their content, not their names", async () => {
    const key = insertKey();
    const img = { type: "image", format: "png", data_base64: "AAAA" };
    await extract(key, { ...base, state: "Receipt: <r1>", assets: { "<r1>": img } });
    expect((await extract(key, { ...base, state: "Receipt: <r2>", assets: { "<r2>": img } })).headers.get("X-Cache-Hits")).toBe("1");
    expect(sent[0]!.body.state).toBe("Receipt: <r1>");
    await extract(key, { ...base, state: "Receipt: <r1>", assets: { "<r1>": { ...img, data_base64: "BBBB" } } });
    expect(sent).toHaveLength(2);
  });

  test("aliases and Cache-Control: no-store are not cached; no-cache asks again", async () => {
    const key = insertKey();
    await extract(key, { ...base, model: "~cloudflare/latest" });
    await extract(key, base, { "Cache-Control": "no-store" });
    expect(cachedCount()).toBe(0);
    await extract(key, base);
    await extract(key, base, { "Cache-Control": "no-cache" });
    expect(sent).toHaveLength(4);
  });

  test("a no-cache refresh replaces the cached reply for later requests", async () => {
    const key = insertKey();
    await extract(key, base);
    reply = body => defaultReply(body).json().then((j: any) => { j.answers.age.value = 37; return Response.json(j); }) as any;
    await extract(key, base, { "Cache-Control": "no-cache" });
    const later = await (await extract(key, base)).json() as any;
    expect(later.answers.age.value).toBe(37);
    expect(sent).toHaveLength(2);
  });

  test("a reply joined from a concurrent no-store request is cached by a request that allows it", async () => {
    const key = insertKey();
    const gate = Promise.withResolvers<void>();
    reply = async body => { await gate.promise; return defaultReply(body); };
    const a = extract(key, base, { "Cache-Control": "no-store" });
    await Bun.sleep(5);
    const b = extract(key, base);
    await Bun.sleep(5);
    gate.resolve();
    await Promise.all([a, b]);
    expect(cachedCount()).toBe(1);
    await extract(key, base);
    expect(sent).toHaveLength(1);
  });

  test("a reply missing a field's answer is a 502, not cached, with its cost logged", async () => {
    reply = () => Response.json({ model: "m", answers: { name: { type: "text", value: "Ada" } }, usage: { input_tokens: 5, output_tokens: 0, cost: 0.25 } });
    const res = await extract(insertKey(), base);
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.code).toBe(502);
    expect(cachedCount()).toBe(0);
    expect(logged()[0]).toMatchObject({ upstream_count: 0, cost_usd: 0.25 });
  });

  test("upstream errors keep OpenRouter's shape", async () => {
    reply = () => Response.json({ error: { code: 400, message: "Invalid request parameters" } }, { status: 400 });
    const res = await extract(insertKey(), base);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: 400, message: "OpenRouter rejected the request: Invalid request parameters", metadata: { type: "invalid_request_error", proxy_code: "upstream_rejected_request" } },
    });
  });

  test("validates model and fields, and the key", async () => {
    const key = insertKey();
    for (const [body, message] of [
      [{ fields: base.fields }, "model is required"],
      [{ model: "m", fields: {} }, "fields must be"],
      [{ model: "m", fields: { a: { unit: "kg" } } }, 'field "a" must be'],
    ] as [object, string][]) {
      const res = await extract(key, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.message).toContain(message);
    }
    expect((await extract("emb_nope", base)).status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test("concurrent identical requests share one upstream call", async () => {
    const key = insertKey();
    const gate = Promise.withResolvers<void>();
    reply = async body => { await gate.promise; return defaultReply(body); };
    const a = extract(key, base);
    const b = extract(key, base);
    await Bun.sleep(5);
    gate.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect(((await ra.json()) as any).answers).toEqual(((await rb.json()) as any).answers);
    expect(sent).toHaveLength(1);
  });

  test("replyProblem wants an answer object with a type for every field", () => {
    expect(replyProblem({ answers: { a: { type: "text", value: null } } }, ["a"])).toBeNull();
    expect(replyProblem({ answers: { a: { value: 1 } } }, ["a"])).not.toBeNull();
    expect(replyProblem({ answers: {} }, ["a"])).not.toBeNull();
    expect(replyProblem({}, ["a"])).not.toBeNull();
  });
});
