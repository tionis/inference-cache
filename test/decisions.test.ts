import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { handleDecisions, handleSystemOne, systemOneModel, canonicalJson, answerProblem, referencedAssets } from "../src/kinds/decisions";
import { handleAdmin } from "../src/admin";
import { maintenanceOptions, evictCache } from "../src/maintenance";
import { db } from "../src/db";
import { generateKey, hashKey } from "../src/auth";
import { resetDb } from "./setup";

// ── A fake OpenRouter Decisions API ───────────────────────────────────────────

type Sent = { url: string; body: any; headers: Headers };
let sent: Sent[] = [];
/** How the fake answers a question, by its type; tests override per call. */
let reply: (body: any) => Response;

const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });

function answerFor(q: any): object {
  switch (q.type) {
    case "noul": return { type: "noul", noul: 0.75 };
    case "choice": {
      const options = Object.keys(q.criteria);
      return { type: "choice", choice: options[0], probabilities: Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.9 : 0.1])), confidence: 0.8 };
    }
    case "score": return { type: "score", score: 1.2, probabilities: { "0": 0.1, "1": 0.6, "2": 0.3 }, confidence: 0.5, legend: {} };
    default: return { type: q.type };
  }
}

function defaultReply(body: any): Response {
  const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]) => [id, answerFor(q)]));
  return Response.json({
    id: "gen-dec-1-abc", model: "typesafe/jev-1.14-20261101", provider: "TypeSafe", answers,
    usage: { input_tokens: 100 * Object.keys(answers).length, output_tokens: 7, cost: 0.001 * Object.keys(answers).length },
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

function decide(key: string, body: object, headers: Record<string, string> = {}) {
  return handleDecisions(new Request("http://x/api/alpha/decisions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));
}

const questions = {
  spam: { type: "noul", instructions: "Is this spam?" },
  topic: { type: "choice", criteria: { sports: "About sports", politics: "About politics", none: "Neither" } },
};
const base = { model: "typesafe/jev-1.14", state: { text: "Buy cheap watches" }, questions };

const logged = () => db.query<{ kind: string; model: string; input_count: number; cache_hits: number; upstream_count: number; upstream_tokens: number; cost_usd: number }, []>(
  "SELECT kind, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd FROM requests ORDER BY id").all();
const cachedCount = () => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM results_cache").get()!.n;

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("POST /api/alpha/decisions", () => {
  test("forwards a cold request and returns OpenRouter's reply, caching each answer", async () => {
    const key = insertKey();
    const res = await decide(key, { ...base, user: "u1" });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Cache-Misses")).toBe("2");
    const body = await res.json() as any;
    expect(body).toEqual({
      id: "gen-dec-1-abc", model: "typesafe/jev-1.14-20261101", provider: "TypeSafe",
      answers: { spam: { type: "noul", noul: 0.75 }, topic: expect.objectContaining({ type: "choice", choice: "sports" }) },
      usage: { input_tokens: 200, output_tokens: 7, cost: 0.002 },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(sent[0]!.body).toEqual({ ...base, user: "u1" });
    expect(cachedCount()).toBe(2);
    expect(logged()).toEqual([{ kind: "decisions", model: "typesafe/jev-1.14", input_count: 2, cache_hits: 0, upstream_count: 2, upstream_tokens: 200, cost_usd: 0.002 }]);
  });

  test("passes fields of OpenRouter's reply it doesn't know through", async () => {
    reply = body => defaultReply(body).json().then((j: any) => Response.json({
      ...j, annotations: [{ type: "url_citation", url: "https://example.com" }], future: 1,
    })) as any;
    const body = await (await decide(insertKey(), base)).json() as any;
    expect(body.annotations).toEqual([{ type: "url_citation", url: "https://example.com" }]);
    expect(body.future).toBe(1);
    expect(body.id).toBe("gen-dec-1-abc");
  });

  test("serves a repeat from the cache, without an upstream call or cost", async () => {
    const key = insertKey();
    await decide(key, base);
    const res = await decide(key, base);
    expect(res.headers.get("X-Cache-Hits")).toBe("2");
    const body = await res.json() as any;
    expect(sent).toHaveLength(1);
    expect(body.id).toMatch(/^gen-dec-cache-/);
    expect(body.model).toBe("typesafe/jev-1.14-20261101");
    expect(body.provider).toBe("TypeSafe");
    expect(body.usage).toEqual({ input_tokens: 0, output_tokens: 0, cost: 0 });
    expect(body.answers.spam).toEqual({ type: "noul", noul: 0.75 });
    expect(logged()[1]).toMatchObject({ input_count: 2, cache_hits: 2, upstream_count: 0, cost_usd: 0 });
  });

  test("sends only the questions that aren't cached; question IDs don't matter", async () => {
    const key = insertKey();
    await decide(key, base);
    const res = await decide(key, {
      ...base,
      questions: { is_spam: questions.spam, mood: { type: "score", criteria: ["sad", "neutral", "happy"] } },
    });
    const body = await res.json() as any;
    expect(sent[1]!.body.questions).toEqual({ mood: { type: "score", criteria: ["sad", "neutral", "happy"] } });
    expect(Object.keys(body.answers)).toEqual(["is_spam", "mood"]);
    expect(body.answers.is_spam).toEqual({ type: "noul", noul: 0.75 });
    expect(body.id).toMatch(/^gen-dec-cache-/); // partly cached: not the upstream id
    expect(body.usage).toEqual({ input_tokens: 100, output_tokens: 7, cost: 0.001 }); // what this request paid
    expect(res.headers.get("X-Cache-Hits")).toBe("1");
    expect(res.headers.get("X-Cache-Misses")).toBe("1");
  });

  test("the state, the model and unknown fields are part of the key; routing fields and key order are not", async () => {
    const key = insertKey();
    await decide(key, base);
    await decide(key, { questions, state: { text: "Buy cheap watches" }, model: "typesafe/jev-1.14", user: "x", session_id: "s", provider: { sort: "price" } });
    expect(sent).toHaveLength(1);
    await decide(key, { ...base, state: { text: "Hello" } });
    await decide(key, { ...base, model: "typesafe/jev-1.13" });
    await decide(key, { ...base, temperature: 0 });
    expect(sent).toHaveLength(4);
  });

  test("repeated questions in one request are asked once", async () => {
    const key = insertKey();
    const res = await decide(key, { ...base, questions: { a: questions.spam, b: questions.spam } });
    const body = await res.json() as any;
    expect(Object.keys(sent[0]!.body.questions)).toEqual(["a"]);
    expect(body.answers).toEqual({ a: { type: "noul", noul: 0.75 }, b: { type: "noul", noul: 0.75 } });
  });

  test("refusals are served but not cached", async () => {
    const key = insertKey();
    reply = body => {
      const r = defaultReply(body);
      return r.json().then((j: any) => { j.answers.spam = { type: "refusal" }; return Response.json(j); }) as any;
    };
    const res = await decide(key, base);
    expect(((await res.json()) as any).answers.spam).toEqual({ type: "refusal" });
    expect(cachedCount()).toBe(1);
    reply = defaultReply;
    await decide(key, base);
    expect(Object.keys(sent[1]!.body.questions)).toEqual(["spam"]);
  });

  test("aliases are not cached; Cache-Control: no-cache refreshes, no-store leaves the cache alone", async () => {
    const key = insertKey();
    await decide(key, { ...base, model: "~typesafe/jev-latest" });
    await decide(key, { ...base, model: "~typesafe/jev-latest" });
    expect(sent).toHaveLength(2);
    expect(cachedCount()).toBe(0);

    await decide(key, base, { "Cache-Control": "no-store" });
    expect(cachedCount()).toBe(0);
    await decide(key, base);
    expect(cachedCount()).toBe(2);
    await decide(key, base, { "Cache-Control": "no-cache" });
    expect(sent).toHaveLength(5);
  });

  test("a no-cache refresh replaces the cached answer for later requests", async () => {
    const key = insertKey();
    const one = { ...base, questions: { spam: questions.spam } };
    await decide(key, one);
    reply = body => Response.json({ model: "typesafe/jev-1.14-20261201", answers: { spam: { type: "noul", noul: 0.3 } },
      usage: { input_tokens: 50, output_tokens: 1, cost: 0.001 } });
    const fresh = await (await decide(key, one, { "Cache-Control": "no-cache" })).json() as any;
    expect(fresh.answers.spam.noul).toBe(0.3);
    const later = await (await decide(key, one)).json() as any;
    expect(later.answers.spam.noul).toBe(0.3);
    expect(later.model).toBe("typesafe/jev-1.14-20261201");
    expect(sent).toHaveLength(2);
    expect(db.query("SELECT entries, tokens FROM cache_stats").get()).toEqual({ entries: 1, tokens: 50 });
  });

  test("an answer joined from a concurrent no-store request is cached by a request that allows it", async () => {
    const key = insertKey();
    const gate = Promise.withResolvers<void>();
    reply = body => gate.promise.then(() => defaultReply(body)) as any;
    const a = decide(key, base, { "Cache-Control": "no-store" });
    await Bun.sleep(5);
    const b = decide(key, base);
    await Bun.sleep(5);
    gate.resolve();
    await Promise.all([a, b]);
    expect(sent).toHaveLength(1);
    expect(cachedCount()).toBe(2);
    await decide(key, base);
    expect(sent).toHaveLength(1);
  });

  test("with assets, only missing questions go, with the assets the state or they refer to", async () => {
    const key = insertKey();
    const assets = {
      found: { type: "image", format: "png", data_base64: "AAAA" },
      poster: { type: "image", format: "png", data_base64: "BBBB" },
      flyer: { type: "image", format: "png", data_base64: "CCCC" },
    };
    const qs = {
      same: { type: "noul", instructions: "Is the dog in `photo` the dog on this poster: poster?" },
      cute: { type: "noul", instructions: "Is the dog in `photo` cute?" },
      kind: { type: "choice", criteria: { flyer: "Like the flyer", other: "Something else" }, instructions: "Which, compared to flyer?" },
    };
    const request = { model: "typesafe/jev-1.14", state: { photo: "found" }, assets, questions: qs };
    // Cold: the whole request goes as it came, assets and all.
    await decide(key, { ...request, questions: { cute: qs.cute } , assets: { found: assets.found } });
    expect(sent[0]!.body.assets).toEqual({ found: assets.found });

    await decide(key, request);
    // "cute" was cached under a different context (other assets), so all three are missing:
    // the whole request goes as it came.
    expect(Object.keys(sent[1]!.body.questions)).toEqual(["same", "cute", "kind"]);
    expect(sent[1]!.body.assets).toEqual(assets);

    await decide(key, { ...request, questions: { cute: qs.cute, same: qs.same, other: { type: "noul", instructions: "Is it outside?" } } });
    // Only "other" is missing; it names no asset, so only the one the state uses goes.
    expect(Object.keys(sent[2]!.body.questions)).toEqual(["other"]);
    expect(sent[2]!.body.assets).toEqual({ found: assets.found });
  });

  test("a partial request without any referenced asset sends none", async () => {
    const key = insertKey();
    const assets = { poster: { type: "image", format: "png", data_base64: "BBBB" } };
    const request = { model: "typesafe/jev-1.14", state: "a lost dog", assets,
      questions: { a: { type: "noul", instructions: "Is it on the poster: poster?" } } };
    await decide(key, request);
    await decide(key, { ...request, questions: { ...request.questions, b: { type: "noul", instructions: "Is it big?" } } });
    expect(Object.keys(sent[1]!.body.questions)).toEqual(["b"]);
    expect("assets" in sent[1]!.body).toBe(false);
  });

  test("assets are keyed by their content, not their names, which go upstream as sent", async () => {
    const key = insertKey();
    const img = (b: string) => ({ type: "image", format: "png", data_base64: b });
    const ask = (name: string, data: string) => decide(key, {
      model: "typesafe/jev-1.14", state: `Photo: ${name}`, assets: { [name]: img(data) },
      questions: { cat: { type: "noul", instructions: `Is there a cat in ${name}?` } },
    });
    await ask("<image:aaaa>", "AAAA");
    expect(sent[0]!.body.state).toBe("Photo: <image:aaaa>");
    expect(Object.keys(sent[0]!.body.assets)).toEqual(["<image:aaaa>"]);
    // Another name for the same picture is a hit; another picture under the old name is not.
    expect((await ask("<image:bbbb>", "AAAA")).headers.get("X-Cache-Hits")).toBe("1");
    expect((await ask("<image:aaaa>", "BBBB")).headers.get("X-Cache-Hits")).toBe("0");
    expect(sent).toHaveLength(2);
  });

  test("forwards the X-Session-Id header", async () => {
    await decide(insertKey(), base, { "X-Session-Id": "abc" });
    expect(sent[0]!.headers.get("X-Session-Id")).toBe("abc");
  });

  test("a malformed answer is a 502; the good ones are cached and the cost is logged", async () => {
    const key = insertKey();
    reply = body => Response.json({ ...base, answers: { spam: { type: "noul", noul: 7 }, topic: answerFor(body.questions.topic) }, usage: { input_tokens: 10, output_tokens: 1, cost: 0.5 } });
    const res = await decide(key, base);
    expect(res.status).toBe(502);
    const body = await res.json() as any;
    expect(body.error.code).toBe(502);
    expect(body.error.message).toContain("1 of 2 new answers were cached");
    expect(cachedCount()).toBe(1);
    expect(logged()[0]).toMatchObject({ upstream_count: 1, cost_usd: 0.5 });
  });

  test("upstream errors use OpenRouter's error shape, with Retry-After passed through", async () => {
    reply = () => Response.json({ error: { code: 429, message: "slow down" } }, { status: 429, headers: { "Retry-After": "7" } });
    const res = await decide(insertKey(), base);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("7");
    expect(await res.json()).toEqual({
      error: { code: 429, message: "OpenRouter rate limit: slow down", metadata: { type: "rate_limit_error", proxy_code: "upstream_rate_limited" } },
    });
  });

  test("a spent budget is a 429 for misses, while cached answers are still served", async () => {
    const key = insertKey(0.001);
    await decide(key, { ...base, questions: { spam: questions.spam } }); // spends the whole budget
    const cached = await decide(key, { ...base, questions: { spam: questions.spam } });
    expect(cached.status).toBe(200);
    const res = await decide(key, base);
    expect(res.status).toBe(429);
    expect(((await res.json()) as any).error.metadata.proxy_code).toBe("budget_exceeded");
    expect(sent).toHaveLength(1);
  });

  test("validates the request and the key", async () => {
    const key = insertKey();
    const cases: [object, string][] = [
      [{ state: "x", questions }, "model is required"],
      [{ model: "m", questions }, "state is required"],
      [{ model: "m", state: "x", questions: {} }, "questions must be"],
      [{ model: "m", state: "x", questions: { q: { criteria: {} } } }, 'question "q" must be'],
      [{ model: "m", state: "x", questions: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`q${i}`, { type: "noul" }])) }, "at most 256"],
    ];
    for (const [body, message] of cases) {
      const res = await decide(key, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.message).toContain(message);
    }
    const res = await decide("emb_nope", base);
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error.code).toBe(401);
    expect(sent).toHaveLength(0);
  });

  test("concurrent identical requests share one upstream call", async () => {
    const key = insertKey();
    const gate = Promise.withResolvers<void>();
    reply = body => gate.promise.then(() => defaultReply(body)) as any;
    const a = decide(key, base);
    const b = decide(key, base);
    await Bun.sleep(5);
    gate.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    expect(((await ra.json()) as any).answers).toEqual(((await rb.json()) as any).answers);
    expect(sent).toHaveLength(1);
  });

  test("cache stats, deletion by model and eviction cover decisions", async () => {
    const key = insertKey();
    await decide(key, base);
    await decide(key, base);
    const admin = (method: string, path: string) => handleAdmin(
      new Request("http://x" + path, { method, headers: { Authorization: `Bearer ${process.env.ADMIN_KEY}` } }), path.split("?")[0]!);
    const stats = await (await admin("GET", "/admin/cache")).json() as any;
    expect(stats.by_model).toEqual([{ model: "typesafe/jev-1.14", kind: "decisions", entries: 2, tokens: 200, hits: 2 }]);

    const saved = maintenanceOptions.cacheMaxEntries;
    maintenanceOptions.cacheMaxEntries = 1;
    try {
      expect(await evictCache()).toBe(1);
    } finally {
      maintenanceOptions.cacheMaxEntries = saved;
    }
    expect(cachedCount()).toBe(1);

    const del = await (await admin("DELETE", "/admin/cache?model=typesafe%2Fjev-1.14")).json() as any;
    expect(del.deleted).toBe(1);
    expect(cachedCount()).toBe(0);
    expect(((await (await admin("GET", "/admin/cache")).json()) as any).by_model).toEqual([]);
  });
});

describe("POST /api/v1/systemone (TypeSafe's SDK)", () => {
  function systemOne(key: string, body: object, headers: Record<string, string> = {}, raw?: Uint8Array) {
    return handleSystemOne(new Request("http://x/api/v1/systemone", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
      body: raw ?? JSON.stringify(body),
    }));
  }

  test("forwards to OpenRouter's System One path with the model as sent, and shares the decisions cache", async () => {
    const key = insertKey();
    const res = await systemOne(key, { model: "jev-1.14", state: base.state, questions });
    expect(res.status).toBe(200);
    expect(sent[0]!.url).toBe("https://openrouter.ai/api/v1/systemone");
    expect(sent[0]!.body.model).toBe("jev-1.14");
    expect(logged()[0]!.model).toBe("typesafe/jev-1.14");

    // The Decisions API with OpenRouter's ID finds the same answers.
    const again = await decide(key, base);
    expect(again.headers.get("X-Cache-Hits")).toBe("2");
    expect(sent).toHaveLength(1);
  });

  test("-latest IDs map to the alias namespace, which is not cached", async () => {
    const key = insertKey();
    await systemOne(key, { model: "jev-latest", state: "x", questions });
    await systemOne(key, { model: "jev-latest", state: "x", questions });
    expect(sent).toHaveLength(2);
    expect(cachedCount()).toBe(0);
    expect(logged()[0]!.model).toBe("~typesafe/jev-latest");
  });

  test("accepts zstd and gzip compressed bodies, rejects multipart and unknown encodings", async () => {
    const key = insertKey();
    const json = Buffer.from(JSON.stringify(base));
    expect((await systemOne(key, {}, { "Content-Encoding": "zstd" }, Bun.zstdCompressSync(json))).status).toBe(200);
    expect((await systemOne(key, {}, { "Content-Encoding": "gzip" }, Bun.gzipSync(json))).status).toBe(200);
    expect(sent).toHaveLength(1); // the second was a cache hit
    expect((await systemOne(key, {}, { "Content-Encoding": "zstd" }, new Uint8Array([1, 2, 3]))).status).toBe(400);
    expect((await systemOne(key, {}, { "Content-Encoding": "compress" }, json)).status).toBe(415);
    expect((await systemOne(key, {}, { "Content-Type": "multipart/form-data; boundary=x" }, json)).status).toBe(400);
  });

  test("the SDK's multipart form: image parts become base64 assets, and the form may be compressed", async () => {
    const key = insertKey();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const form = (payload: object, file: Blob) => {
      const f = new FormData();
      f.append("request", new Blob([JSON.stringify(payload)], { type: "application/json" }));
      f.append("asset-0", file, "asset-0");
      return new Response(f);
    };
    const payload = { model: "jev-1.14", state: "Is <image:ab> a cat?", questions, assets: { "<image:ab>": { type: "image", part: "asset-0" } } };
    const r = form(payload, new Blob([png], { type: "image/png" }));
    const ct = r.headers.get("content-type")!; // before the body is read: Bun drops it after
    const bytes = new Uint8Array(await r.arrayBuffer());

    const res = await systemOne(key, {}, { "Content-Type": ct, "Content-Encoding": "zstd" }, Bun.zstdCompressSync(bytes));
    expect(res.status).toBe(200);
    expect(sent[0]!.body.assets).toEqual({ "<image:ab>": { type: "image", format: "png", data_base64: Buffer.from(png).toString("base64") } });

    // The same image as JSON hits the cache: the key is the image, not how it was sent.
    const again = await decide(key, { ...sent[0]!.body, model: "typesafe/jev-1.14" });
    expect(again.headers.get("X-Cache-Hits")).toBe("2");

    const gif = form(payload, new Blob([new Uint8Array([0x47, 0x49, 0x46])], { type: "image/gif" }));
    const gifType = gif.headers.get("content-type")!;
    expect((await systemOne(key, {}, { "Content-Type": gifType }, new Uint8Array(await gif.arrayBuffer()))).status).toBe(400);
  });

  test("systemOneModel", () => {
    expect(systemOneModel("jev-1.14")).toBe("typesafe/jev-1.14");
    expect(systemOneModel("jev-latest")).toBe("~typesafe/jev-latest");
    expect(systemOneModel("typesafe/jev-1.14")).toBe("typesafe/jev-1.14");
  });
});

describe("helpers", () => {
  test("canonicalJson sorts keys at every level and keeps array order", () => {
    expect(canonicalJson({ b: [2, { d: 1, c: 2 }], a: "x" })).toBe('{"a":"x","b":[2,{"c":2,"d":1}]}');
  });

  test("answerProblem accepts well-formed answers, refusals and unknown types", () => {
    expect(answerProblem({ type: "noul", noul: 0.2 }, "noul")).toBeNull();
    expect(answerProblem({ type: "refusal" }, "score")).toBeNull();
    expect(answerProblem({ type: "box", box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: 1 }, "box")).toBeNull();
    expect(answerProblem({ type: "future" }, "future")).toBeNull();
    expect(answerProblem({ type: "choice", choice: "a" }, "choice")).not.toBeNull();
    expect(answerProblem({ type: "noul", noul: 0.2 }, "choice")).not.toBeNull();
    expect(answerProblem(null, "noul")).not.toBeNull();
  });

  test("referencedAssets finds keys in state, instructions and criteria values, not in object keys", () => {
    const assets = { a1: 1, b2: 2, c3: 3, d4: 4 };
    const used = referencedAssets(assets, { a1: "x", nested: ["see b2 here"] }, [
      { type: "choice", criteria: { d4: "option named like an asset", o: "compare with c3" } },
    ]);
    expect(Object.keys(used).sort()).toEqual(["b2", "c3"]);
  });
});
