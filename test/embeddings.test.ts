import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { handleEmbeddings, embeddingOptions } from "../src/kinds/embeddings";
import { db } from "../src/db";
import { generateKey, hashKey } from "../src/auth";
import { cacheKey, keyModel, putCached } from "../src/cache";
import { resetDb } from "./setup";

/** Values as they come back from float32 storage. */
const f32 = (v: number[]) => Array.from(Float32Array.from(v));

// ── Helpers ───────────────────────────────────────────────────────────────────

function embReq(key: string, body: object) {
  return new Request("http://localhost/v1/embeddings", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function insertKey(name: string, budgetUsd: number | null = null): { id: number; raw: string } {
  const raw = generateKey();
  const hash = hashKey(raw);
  const r = db.run(
    "INSERT INTO api_keys (key_hash, key_prefix, name, budget_usd) VALUES (?, ?, ?, ?)",
    [hash, raw.slice(0, 12) + "...", name, budgetUsd],
  );
  return { id: Number(r.lastInsertRowid), raw };
}

function mockUpstream(embedding: number[], costUsd = 0.0001, tokens = 4) {
  (globalThis as { fetch: unknown }).fetch = async () =>
    Response.json({
      data: [{ embedding, index: 0 }],
      usage: { total_tokens: tokens, cost: costUsd },
    });
}

function mockUpstreamBatch(embeddings: number[][]) {
  (globalThis as { fetch: unknown }).fetch = async () =>
    Response.json({
      data: embeddings.map((embedding, index) => ({ embedding, index })),
      usage: { total_tokens: embeddings.length * 4, cost: 0.001 },
    });
}

let savedFetch: typeof fetch;
beforeEach(() => {
  savedFetch = globalThis.fetch;
  resetDb();
});
afterEach(() => {
  globalThis.fetch = savedFetch;
});

// ── Authentication ─────────────────────────────────────────────────────────────

describe("error format", () => {
  test("errors use the OpenAI shape", async () => {
    const res = await handleEmbeddings(embReq("emb_unknown", { model: "m", input: "x" }));
    expect(res.status).toBe(401);
    expect(await res.json() as any).toEqual({
      error: { message: "Invalid or disabled API key", type: "authentication_error", code: null },
    });
  });

  test("validation errors are invalid_request_error", async () => {
    const { raw } = insertKey("t");
    const res = await handleEmbeddings(embReq(raw, { input: "x" }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.type).toBe("invalid_request_error");
  });
});

describe("authentication", () => {
  test("rejects request with no Authorization header", async () => {
    const req = new Request("http://localhost/v1/embeddings", { method: "POST" });
    expect((await handleEmbeddings(req)).status).toBe(401);
  });

  test("rejects request with a non-Bearer scheme", async () => {
    const req = new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { Authorization: "Basic dXNlcjpwYXNz" },
    });
    expect((await handleEmbeddings(req)).status).toBe(401);
  });

  test("rejects an unknown API key", async () => {
    const res = await handleEmbeddings(embReq("emb_notakey", { model: "m", input: "hi" }));
    expect(res.status).toBe(401);
  });

  test("rejects a disabled API key", async () => {
    const raw = generateKey();
    db.run(
      "INSERT INTO api_keys (key_hash, key_prefix, name, enabled) VALUES (?, ?, ?, 0)",
      [hashKey(raw), raw.slice(0, 12) + "...", "disabled"],
    );
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: "hi" }));
    expect(res.status).toBe(401);
  });
});

// ── Input Validation ──────────────────────────────────────────────────────────

describe("input validation", () => {
  test("rejects invalid JSON body", async () => {
    const { raw } = insertKey("t");
    const req = new Request("http://localhost/v1/embeddings", {
      method: "POST",
      headers: { Authorization: `Bearer ${raw}`, "Content-Type": "application/json" },
      body: "not json",
    });
    expect((await handleEmbeddings(req)).status).toBe(400);
  });

  test("rejects missing model field", async () => {
    const { raw } = insertKey("t");
    const res = await handleEmbeddings(embReq(raw, { input: "hello" }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.message).toMatch(/model/i);
  });

  test("rejects missing input field", async () => {
    const { raw } = insertKey("t");
    const res = await handleEmbeddings(embReq(raw, { model: "m" }));
    expect(res.status).toBe(400);
  });

  test("rejects empty input array", async () => {
    const { raw } = insertKey("t");
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: [] }));
    expect(res.status).toBe(400);
  });

  test("accepts a string input", async () => {
    const { raw } = insertKey("t");
    mockUpstream([0.1, 0.2]);
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: "hello" }));
    expect(res.status).toBe(200);
  });

  test("accepts an array of strings", async () => {
    const { raw } = insertKey("t");
    mockUpstreamBatch([[0.1], [0.2]]);
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: ["a", "b"] }));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data).toHaveLength(2);
  });
});

// ── Cache Hits ────────────────────────────────────────────────────────────────

describe("cache hit path", () => {
  test("returns cached embedding without calling upstream", async () => {
    const { raw } = insertKey("t");
    const model = "openai/text-embedding-3-small";
    const key = cacheKey(model, "cached input");
    putCached(key, model, [0.1, 0.2, 0.3], 4);

    let fetchCalled = false;
    (globalThis as { fetch: unknown }).fetch = async () => { fetchCalled = true; return Response.json({}); };

    const res = await handleEmbeddings(embReq(raw, { model, input: "cached input" }));
    expect(res.status).toBe(200);
    expect(fetchCalled).toBe(false);

    const body = await res.json() as any;
    expect(body.data[0].embedding).toEqual(f32([0.1, 0.2, 0.3]));
  });

  test("partial batch: cache hit + upstream miss are merged correctly", async () => {
    const { raw } = insertKey("t");
    const model = "openai/text-embedding-3-small";

    // Pre-cache the first input only
    const key0 = cacheKey(model, "cached");
    putCached(key0, model, [1, 1, 1], 3);

    // Upstream will serve the second input
    (globalThis as { fetch: unknown }).fetch = async () =>
      Response.json({
        data: [{ embedding: [2, 2, 2], index: 0 }],
        usage: { total_tokens: 4, cost: 0.0001 },
      });

    const res = await handleEmbeddings(embReq(raw, { model, input: ["cached", "uncached"] }));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data).toHaveLength(2);
    // Index ordering must be preserved
    expect(body.data[0].embedding).toEqual([1, 1, 1]);
    expect(body.data[1].embedding).toEqual([2, 2, 2]);
  });

  test("fully cached batch does not call upstream at all", async () => {
    const { raw } = insertKey("t");
    const model = "openai/text-embedding-3-small";
    putCached(cacheKey(model, "a"), model, [0.1], 2);
    putCached(cacheKey(model, "b"), model, [0.2], 2);

    let fetchCalled = false;
    (globalThis as { fetch: unknown }).fetch = async () => { fetchCalled = true; return Response.json({}); };

    const res = await handleEmbeddings(embReq(raw, { model, input: ["a", "b"] }));
    expect(res.status).toBe(200);
    expect(fetchCalled).toBe(false);
  });
});

// ── Upstream Fetch ────────────────────────────────────────────────────────────

describe("upstream fetch path", () => {
  test("returns embedding from upstream and stores it in cache", async () => {
    const { raw } = insertKey("t");
    const model = "openai/text-embedding-3-small";
    mockUpstream([0.5, 0.6, 0.7]);

    const res = await handleEmbeddings(embReq(raw, { model, input: "fresh input" }));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data[0].embedding).toEqual(f32([0.5, 0.6, 0.7]));

    // Verify stored in cache
    const cached = (await import("../src/cache")).getCached(cacheKey(model, "fresh input"));
    expect(cached).not.toBeNull();
    expect(cached!.embedding).toEqual(f32([0.5, 0.6, 0.7]));
  });

  test("returns 502 when upstream call fails", async () => {
    const { raw } = insertKey("t");
    (globalThis as { fetch: unknown }).fetch = async () => new Response("Internal Server Error", { status: 500 });

    const res = await handleEmbeddings(embReq(raw, { model: "m", input: "test" }));
    expect(res.status).toBe(502);
  });

  test("returns 502 when upstream throws a network error", async () => {
    const { raw } = insertKey("t");
    (globalThis as { fetch: unknown }).fetch = async () => { throw new Error("Network failure"); };

    const res = await handleEmbeddings(embReq(raw, { model: "m", input: "test" }));
    expect(res.status).toBe(502);
  });

  test("response includes correct usage token count", async () => {
    const { raw } = insertKey("t");
    mockUpstream([0.1], 0.0001, 7);

    const body = await (await handleEmbeddings(embReq(raw, { model: "m", input: "tok" }))).json() as any;
    expect(body.usage.total_tokens).toBe(7);
    expect(body.usage.prompt_tokens).toBe(7);
  });
});

// ── Budget Enforcement ────────────────────────────────────────────────────────

describe("budget enforcement", () => {
  test("returns 429 when key's budget is exhausted", async () => {
    const { id, raw } = insertKey("limited", 0.001);
    db.run(
      "INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd) VALUES (?, ?, 1, 0, 1, 100, 0.002)",
      [id, "m"],
    );

    let fetchCalled = false;
    (globalThis as { fetch: unknown }).fetch = async () => { fetchCalled = true; return Response.json({}); };

    const res = await handleEmbeddings(embReq(raw, { model: "m", input: "uncached" }));
    expect(res.status).toBe(429);
    expect(fetchCalled).toBe(false);
    expect((await res.json() as any).error).toMatchObject({ type: "insufficient_quota", code: "budget_exceeded" });
  });

  test("still serves cached content when budget is exhausted", async () => {
    const { id, raw } = insertKey("limited", 0.001);
    db.run(
      "INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd) VALUES (?, ?, 1, 0, 1, 100, 0.002)",
      [id, "m"],
    );

    const model = "openai/text-embedding-3-small";
    putCached(cacheKey(model, "pre-cached"), model, [9, 8, 7], 3);

    const res = await handleEmbeddings(embReq(raw, { model, input: "pre-cached" }));
    expect(res.status).toBe(200);
    expect((await res.json() as any).data[0].embedding).toEqual([9, 8, 7]);
  });

  test("parallel requests can't all pass the check before the first is logged", async () => {
    // $0.009 spent at $0.001 per token, $0.01 limit: room for one more small call.
    const { id, raw } = insertKey("limited", 0.01);
    db.run(
      "INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd) VALUES (?, ?, 1, 0, 1, 9, 0.009)",
      [id, "m"],
    );

    // The upstream call hangs until released.
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    (globalThis as { fetch: unknown }).fetch = async () => {
      calls++;
      await gate.promise;
      return Response.json({ data: [{ embedding: [0.1], index: 0 }], usage: { total_tokens: 2, cost: 0.0005 } });
    };

    const first = handleEmbeddings(embReq(raw, { model: "m", input: "first input" }));
    await Bun.sleep(5);
    // ~3 tokens ≈ $0.003 is reserved by the first request: 0.009 + 0.003 ≥ 0.01
    const second = await handleEmbeddings(embReq(raw, { model: "m", input: "second input" }));
    expect(second.status).toBe(429);
    expect((await second.json() as any).error.message).toContain("for requests in progress");
    expect(calls).toBe(1);

    gate.resolve();
    expect((await first).status).toBe(200);

    // Logged and released: $0.0095 spent leaves room again.
    const third = await handleEmbeddings(embReq(raw, { model: "m", input: "third input" }));
    expect(third.status).toBe(200);
  });

  test("the reservation is released when the upstream call fails", async () => {
    const { id, raw } = insertKey("limited", 0.01);
    db.run(
      "INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd) VALUES (?, ?, 1, 0, 1, 9, 0.009)",
      [id, "m"],
    );
    (globalThis as { fetch: unknown }).fetch = async () => new Response("bad", { status: 400 });
    expect((await handleEmbeddings(embReq(raw, { model: "m", input: "fails" }))).status).toBe(400);

    mockUpstream([0.1]);
    expect((await handleEmbeddings(embReq(raw, { model: "m", input: "works" }))).status).toBe(200);
  });

  test("unlimited budget (null) always allows upstream calls", async () => {
    const { raw } = insertKey("unlimited", null);
    mockUpstream([0.1]);

    // Run many requests
    for (let i = 0; i < 3; i++) {
      const res = await handleEmbeddings(embReq(raw, { model: "m", input: `input-${i}` }));
      expect(res.status).toBe(200);
    }
  });
});

// ── Request Logging ───────────────────────────────────────────────────────────

describe("request logging", () => {
  test("logs a fully-cached request", async () => {
    const { id, raw } = insertKey("t");
    const model = "openai/text-embedding-3-small";
    putCached(cacheKey(model, "hi"), model, [0.1], 2);

    await handleEmbeddings(embReq(raw, { model, input: "hi" }));

    const row = db.query<any, [number]>("SELECT * FROM requests WHERE key_id = ?").get(id);
    expect(row).not.toBeNull();
    expect(row.input_count).toBe(1);
    expect(row.cache_hits).toBe(1);
    expect(row.upstream_count).toBe(0);
    expect(row.cost_usd).toBe(0);
  });

  test("logs an upstream request with correct cost", async () => {
    const { id, raw } = insertKey("t");
    mockUpstream([0.1], 0.0025, 10);

    await handleEmbeddings(embReq(raw, { model: "m", input: "new text" }));

    const row = db.query<any, [number]>("SELECT * FROM requests WHERE key_id = ?").get(id);
    expect(row.input_count).toBe(1);
    expect(row.cache_hits).toBe(0);
    expect(row.upstream_count).toBe(1);
    expect(row.cost_usd).toBeCloseTo(0.0025);
    expect(row.upstream_tokens).toBe(10);
  });

  test("logs a mixed batch correctly", async () => {
    const { id, raw } = insertKey("t");
    const model = "m";
    putCached(cacheKey(model, "cached"), model, [1], 2);

    (globalThis as { fetch: unknown }).fetch = async () =>
      Response.json({
        data: [{ embedding: [2], index: 0 }],
        usage: { total_tokens: 5, cost: 0.001 },
      });

    await handleEmbeddings(embReq(raw, { model, input: ["cached", "miss"] }));

    const row = db.query<any, [number]>("SELECT * FROM requests WHERE key_id = ?").get(id);
    expect(row.input_count).toBe(2);
    expect(row.cache_hits).toBe(1);
    expect(row.upstream_count).toBe(1);
  });

  test("response object matches OpenAI embedding format", async () => {
    const { raw } = insertKey("t");
    mockUpstream([0.1, 0.2]);

    const body = await (await handleEmbeddings(embReq(raw, { model: "m", input: "test" }))).json() as any;
    expect(body.object).toBe("list");
    expect(body.data[0].object).toBe("embedding");
    expect(body.data[0].index).toBe(0);
    expect(body.data[0].embedding).toEqual(f32([0.1, 0.2]));
    expect(body.model).toBe("m");
    expect(body.usage).toMatchObject({ prompt_tokens: expect.any(Number), total_tokens: expect.any(Number) });
  });
});

describe("input limits and repeats", () => {
  test("rejects more than MAX_INPUTS inputs", async () => {
    const { raw } = insertKey("t");
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: Array(2049).fill("x") }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.message).toMatch(/2048/);
  });

  test("rejects token arrays instead of embedding their string form", async () => {
    const { raw } = insertKey("t");
    for (const input of [[[1, 2, 3]], [1, 2, 3], ["ok", 5]]) {
      const res = await handleEmbeddings(embReq(raw, { model: "m", input }));
      expect(res.status).toBe(400);
    }
  });

  test("sends each distinct input upstream once and fills every position", async () => {
    const { id, raw } = insertKey("t");
    const sent: string[][] = [];
    (globalThis as { fetch: unknown }).fetch = (async (_u: string, init: RequestInit) => {
      const input = JSON.parse(init.body as string).input as string[];
      sent.push(input);
      return Response.json({
        data: input.map((s, index) => ({ index, embedding: [s.charCodeAt(0)] })),
        usage: { total_tokens: input.length, cost: 0.01 },
      });
    }) as unknown as typeof fetch;

    const res = await handleEmbeddings(embReq(raw, { model: "m", input: ["a", "a", "b", "a"] }));
    expect(res.status).toBe(200);
    expect(sent).toEqual([["a", "b"]]);
    const body = await res.json() as any;
    expect(body.data.map((d: any) => [d.index, d.embedding[0]])).toEqual([[0, 97], [1, 97], [2, 98], [3, 97]]);

    const log = db.query("SELECT input_count, cache_hits, upstream_count FROM requests WHERE key_id = ?").get(id);
    expect(log).toEqual({ input_count: 4, cache_hits: 2, upstream_count: 2 });
  });
});

describe("chunked upstream calls", () => {
  let saved: typeof embeddingOptions;
  beforeEach(() => { saved = { ...embeddingOptions }; embeddingOptions.upstreamBatch = 2; embeddingOptions.concurrency = 1; });
  afterEach(() => { Object.assign(embeddingOptions, saved); });

  /** Fake OpenRouter: records batches; fails any batch containing an input in `failOn`. */
  function fakeUpstream(failOn: Set<string> = new Set()) {
    const batches: string[][] = [];
    let inFlight = 0, maxInFlight = 0;
    (globalThis as { fetch: unknown }).fetch = (async (_u: string, init: RequestInit) => {
      const input = JSON.parse(init.body as string).input as string[];
      batches.push(input);
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(5);
      inFlight--;
      if (input.some(s => failOn.has(s))) return Response.json({ error: { message: "bad input" } }, { status: 400 });
      return Response.json({
        data: input.map((s, index) => ({ index, embedding: [Number(s.slice(1))] })),
        usage: { total_tokens: input.length, cost: 0.01 },
      });
    }) as unknown as typeof fetch;
    return { batches, maxInFlight: () => maxInFlight };
  }

  test("splits misses into batches and reassembles the response in order", async () => {
    const { raw } = insertKey("t");
    const up = fakeUpstream();
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: ["t1", "t2", "t3", "t4", "t5"] }));
    expect(res.status).toBe(200);
    expect(up.batches).toEqual([["t1", "t2"], ["t3", "t4"], ["t5"]]);
    expect((await res.json() as any).data.map((d: any) => d.embedding[0])).toEqual([1, 2, 3, 4, 5]);
  });

  test("respects the concurrency limit", async () => {
    embeddingOptions.concurrency = 2;
    const { raw } = insertKey("t");
    const up = fakeUpstream();
    await handleEmbeddings(embReq(raw, { model: "m", input: ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"] }));
    expect(up.batches).toHaveLength(4);
    expect(up.maxInFlight()).toBe(2);
  });

  test("a failed batch keeps earlier batches cached and their cost logged", async () => {
    const { id, raw } = insertKey("t");
    const up = fakeUpstream(new Set(["t3"]));
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: ["t1", "t2", "t3", "t4", "t5"] }));
    expect(res.status).toBe(400);
    expect((await res.json() as any).error.message).toMatch(/2 of 5 new inputs were embedded and cached/);
    expect(up.batches).toEqual([["t1", "t2"], ["t3", "t4"]]); // stops after the failure

    const log = db.query("SELECT input_count, cache_hits, upstream_count, cost_usd FROM requests WHERE key_id = ?").get(id);
    expect(log).toEqual({ input_count: 5, cache_hits: 0, upstream_count: 2, cost_usd: 0.01 });

    // Retrying only fetches what is still missing
    up.batches.length = 0;
    const again = await handleEmbeddings(embReq(raw, { model: "m", input: ["t1", "t2", "t4", "t5"] }));
    expect(again.status).toBe(200);
    expect(up.batches).toEqual([["t4", "t5"]]);
  });
});

describe("concurrent requests share upstream calls", () => {
  function slowUpstream(fail = false) {
    const batches: string[][] = [];
    (globalThis as { fetch: unknown }).fetch = (async (_u: string, init: RequestInit) => {
      const input = JSON.parse(init.body as string).input as string[];
      batches.push(input);
      await Bun.sleep(20);
      if (fail) return Response.json({ error: { message: "bad" } }, { status: 400 });
      return Response.json({
        data: input.map((s, index) => ({ index, embedding: [s.length] })),
        usage: { total_tokens: input.length, cost: 0.01 },
      });
    }) as unknown as typeof fetch;
    return batches;
  }

  test("a second request waits for the first one's fetch instead of paying again", async () => {
    const a = insertKey("a"), b = insertKey("b");
    const batches = slowUpstream();
    const [ra, rb] = await Promise.all([
      handleEmbeddings(embReq(a.raw, { model: "m", input: ["xx", "yyy"] })),
      handleEmbeddings(embReq(b.raw, { model: "m", input: ["yyy", "z"] })),
    ]);
    expect(batches).toEqual([["xx", "yyy"], ["z"]]);
    expect((await ra.json() as any).data.map((d: any) => d.embedding[0])).toEqual([2, 3]);
    expect((await rb.json() as any).data.map((d: any) => d.embedding[0])).toEqual([3, 1]);

    const logB = db.query("SELECT cache_hits, upstream_count, cost_usd FROM requests WHERE key_id = ?").get(b.id);
    expect(logB).toEqual({ cache_hits: 1, upstream_count: 1, cost_usd: 0.01 });
  });

  test("a waiting request gets the error when the shared fetch fails, and nothing stays claimed", async () => {
    const a = insertKey("a"), b = insertKey("b");
    slowUpstream(true);
    const [ra, rb] = await Promise.all([
      handleEmbeddings(embReq(a.raw, { model: "m", input: "same" })),
      handleEmbeddings(embReq(b.raw, { model: "m", input: "same" })),
    ]);
    expect(ra.status).toBe(400);
    expect(rb.status).toBe(400);

    const batches = slowUpstream();
    const rc = await handleEmbeddings(embReq(a.raw, { model: "m", input: "same" }));
    expect(rc.status).toBe(200);
    expect(batches).toEqual([["same"]]);
  });
});

describe("dimensions and model aliases", () => {
  function recordingUpstream() {
    const calls: { model: string; input: string[]; dimensions?: number }[] = [];
    (globalThis as { fetch: unknown }).fetch = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      calls.push(body);
      const dim = body.dimensions ?? 3;
      return Response.json({
        data: body.input.map((_: string, index: number) => ({ index, embedding: Array(dim).fill(0.5) })),
        usage: { total_tokens: 1, cost: 0 },
      });
    }) as unknown as typeof fetch;
    return calls;
  }

  test("forwards dimensions and caches per dimension count", async () => {
    const { raw } = insertKey("t");
    const calls = recordingUpstream();
    const r1 = await handleEmbeddings(embReq(raw, { model: "m", input: "x", dimensions: 2 }));
    expect((await r1.json() as any).data[0].embedding).toHaveLength(2);
    await handleEmbeddings(embReq(raw, { model: "m", input: "x", dimensions: 2 })); // cached
    await handleEmbeddings(embReq(raw, { model: "m", input: "x" }));               // different key
    expect(calls.map(c => c.dimensions)).toEqual([2, undefined]);
    expect(db.query("SELECT COUNT(*) AS n FROM embeddings_cache").get()).toEqual({ n: 2 });
    expect(keyModel("m", 2)).toBe("m#dimensions=2");
  });

  test("rejects invalid dimensions", async () => {
    const { raw } = insertKey("t");
    for (const dimensions of [0, -1, 1.5, "256", 70000]) {
      expect((await handleEmbeddings(embReq(raw, { model: "m", input: "x", dimensions }))).status).toBe(400);
    }
  });

  test("rejects upstream vectors of the wrong dimension", async () => {
    const { raw } = insertKey("t");
    (globalThis as { fetch: unknown }).fetch = (async () => Response.json({ data: [{ index: 0, embedding: [1, 2, 3] }] })) as unknown as typeof fetch;
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: "x", dimensions: 2 }));
    expect(res.status).toBe(502);
  });

  test("bare OpenAI names use the openai/ ID upstream and share its cache", async () => {
    const { raw } = insertKey("t");
    const calls = recordingUpstream();
    const r1 = await handleEmbeddings(embReq(raw, { model: "text-embedding-3-small", input: "x" }));
    expect((await r1.json() as any).model).toBe("text-embedding-3-small");
    expect(calls.map(c => c.model)).toEqual(["openai/text-embedding-3-small"]);

    await handleEmbeddings(embReq(raw, { model: "openai/text-embedding-3-small", input: "x" }));
    expect(calls).toHaveLength(1);
  });

  test("adopts vectors cached under a bare name before canonicalisation", async () => {
    const { raw } = insertKey("t");
    putCached(cacheKey("text-embedding-3-small", "old"), "text-embedding-3-small", [9, 9], 2);
    const calls = recordingUpstream();
    const res = await handleEmbeddings(embReq(raw, { model: "text-embedding-3-small", input: "old" }));
    expect((await res.json() as any).data[0].embedding).toEqual([9, 9]);
    expect(calls).toHaveLength(0);
    // Copied to the canonical key, so the prefixed name hits too
    await handleEmbeddings(embReq(raw, { model: "openai/text-embedding-3-small", input: "old" }));
    expect(calls).toHaveLength(0);
  });
});

describe("cache headers", () => {
  test("report hits and misses for the request", async () => {
    const { raw } = insertKey("t");
    putCached(cacheKey("m", "cached"), "m", [1], 1);
    (globalThis as { fetch: unknown }).fetch = (async (_u: string, init: RequestInit) => {
      const input = JSON.parse(init.body as string).input as string[];
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [2] })), usage: {} });
    }) as unknown as typeof fetch;
    const res = await handleEmbeddings(embReq(raw, { model: "m", input: ["cached", "new", "new", "other"] }));
    expect(res.headers.get("x-cache-hits")).toBe("2");   // "cached" + the repeat of "new"
    expect(res.headers.get("x-cache-misses")).toBe("2"); // "new" and "other"
  });
});
