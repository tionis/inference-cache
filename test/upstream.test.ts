import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { fetchEmbeddings, UpstreamError, upstreamMessage, upstreamOptions } from "../src/upstream";
import { vectorProblem } from "../src/vectors";
import { handleEmbeddings } from "../src/kinds/embeddings";
import { db } from "../src/db";
import { hashKey } from "../src/auth";
import { resetDb } from "./setup";

let savedFetch: typeof fetch;
beforeEach(() => { savedFetch = globalThis.fetch; resetDb(); });
afterEach(() => { globalThis.fetch = savedFetch; });

const respond = (body: unknown, init?: ResponseInit) => {
  globalThis.fetch = (async () =>
    typeof body === "string" ? new Response(body, init) : Response.json(body, init)) as unknown as typeof fetch;
};
const item = (index: number, embedding: unknown) => ({ index, embedding });

describe("vectorProblem", () => {
  test("accepts finite number arrays", () => {
    expect(vectorProblem([0.1, -2, 3e-8])).toBeNull();
    expect(vectorProblem([1, 2], 2)).toBeNull();
  });
  test("rejects everything else", () => {
    expect(vectorProblem("AAAA")).toMatch(/array/);
    expect(vectorProblem(42)).toMatch(/array/);
    expect(vectorProblem(null)).toMatch(/null/);
    expect(vectorProblem([])).toMatch(/empty/);
    expect(vectorProblem([1, null])).toMatch(/element 1/);
    expect(vectorProblem([1, "2"])).toMatch(/element 1/);
    expect(vectorProblem([1, Infinity])).toMatch(/element 1/);
    expect(vectorProblem([1, 2], 3)).toMatch(/3 dimensions/);
  });
});

describe("fetchEmbeddings validation", () => {
  test("returns vectors ordered by index", async () => {
    respond({ data: [item(1, [2]), item(0, [1])], usage: { total_tokens: 4, cost: 0.5 } });
    expect(await fetchEmbeddings("m", ["a", "b"])).toEqual({ embeddings: [[1], [2]], tokens: 4, cost_usd: 0.5 });
  });

  const bad: [string, unknown][] = [
    ["no data array", { error: { message: "No endpoints found" } }],
    ["fewer embeddings than inputs", { data: [item(0, [1])] }],
    ["more embeddings than inputs", { data: [item(0, [1]), item(1, [2]), item(2, [3])] }],
    ["a string embedding (e.g. base64)", { data: [item(0, "AAAA"), item(1, "AAAA")] }],
    ["a null element", { data: [item(0, [1, null]), item(1, [1, 2])] }],
    ["inconsistent dimensions", { data: [item(0, [1, 2]), item(1, [1])] }],
    ["a duplicate index", { data: [item(0, [1]), item(0, [2])] }],
    ["a missing index", { data: [{ embedding: [1] }, item(1, [2])] }],
  ];
  for (const [label, body] of bad) {
    test(`rejects ${label}`, async () => {
      respond(body);
      await expect(fetchEmbeddings("m", ["a", "b"])).rejects.toBeInstanceOf(UpstreamError);
    });
  }

  test("rejects a non-JSON 200", async () => {
    respond("<html>cloudflare</html>");
    await expect(fetchEmbeddings("m", ["a"])).rejects.toThrow(/non-JSON/);
  });

  test("wraps network errors", async () => {
    globalThis.fetch = (async () => { throw new TypeError("ECONNRESET"); }) as unknown as typeof fetch;
    await expect(fetchEmbeddings("m", ["a"])).rejects.toThrow(/unreachable.*ECONNRESET/);
  });
});

describe("malformed upstream data is never cached", () => {
  test("returns 502 and caches nothing", async () => {
    db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_v")]);
    respond({ data: [item(0, "AAAA"), item(1, [1])] });
    const res = await handleEmbeddings(new Request("http://x/v1/embeddings", {
      method: "POST",
      headers: { Authorization: "Bearer emb_v" },
      body: JSON.stringify({ model: "m", input: ["a", "b"] }),
    }));
    expect(res.status).toBe(502);
    expect(db.query("SELECT COUNT(*) AS n FROM embeddings_cache").get()).toEqual({ n: 0 });
  });
});

describe("upstream status mapping", () => {
  const cases: [number, number, string, string][] = [
    [400, 400, "invalid_request_error", "upstream_rejected_request"],
    [404, 400, "invalid_request_error", "upstream_rejected_request"],
    [413, 400, "invalid_request_error", "upstream_rejected_request"],
    [422, 400, "invalid_request_error", "upstream_rejected_request"],
    [429, 429, "rate_limit_error", "upstream_rate_limited"],
    [402, 503, "insufficient_quota", "upstream_credits_exhausted"],
    [401, 503, "upstream_error", "upstream_auth_failed"],
    [403, 503, "upstream_error", "upstream_auth_failed"],
    [500, 502, "upstream_error", "upstream_error"],
    [503, 502, "upstream_error", "upstream_error"],
  ];
  for (const [upstream, status, type, code] of cases) {
    test(`OpenRouter ${upstream} → ${status} ${code}`, async () => {
      respond({ error: { message: "nope" } }, { status: upstream });
      const err = await fetchEmbeddings("m", ["a"]).catch(e => e);
      expect(err).toBeInstanceOf(UpstreamError);
      expect(err).toMatchObject({ status, type, code });
      expect(err.message).toContain("nope");
    });
  }

  test("passes Retry-After through on 429", async () => {
    respond({ error: { message: "slow down" } }, { status: 429, headers: { "Retry-After": "7" } });
    expect(await fetchEmbeddings("m", ["a"]).catch(e => e)).toMatchObject({ status: 429, retryAfter: "7" });
  });

  test("maps an error reported inside a 200 by its code", async () => {
    respond({ error: { message: "No endpoints found", code: 404 } });
    expect(await fetchEmbeddings("m", ["a"]).catch(e => e)).toMatchObject({ status: 400, message: expect.stringContaining("No endpoints found") });
  });

  test("the client gets the mapped status, type and Retry-After", async () => {
    db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_s")]);
    respond({ error: { message: "slow down" } }, { status: 429, headers: { "Retry-After": "7" } });
    const res = await handleEmbeddings(new Request("http://x/v1/embeddings", {
      method: "POST", headers: { Authorization: "Bearer emb_s" }, body: JSON.stringify({ model: "m", input: "a" }),
    }));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(((await res.json()) as { error: unknown }).error).toMatchObject({ type: "rate_limit_error", code: "upstream_rate_limited" });
  });
});

describe("upstreamMessage", () => {
  test("extracts error.message from JSON", () => {
    expect(upstreamMessage('{"error":{"message":"Input too long"}}')).toBe("Input too long");
  });
  test("summarises HTML pages", () => {
    expect(upstreamMessage("<!doctype html><html>…</html>")).toBe("(HTML error page)");
  });
  test("collapses whitespace and truncates long text", () => {
    const m = upstreamMessage("a  b\n" + "x".repeat(1000));
    expect(m.startsWith("a b x")).toBe(true);
    expect(m.length).toBeLessThanOrEqual(301);
  });
});

describe("timeout and retries", () => {
  const ok = () => Response.json({ data: [item(0, [1])], usage: {} });

  function script(steps: (() => Response | Promise<Response>)[]) {
    let calls = 0;
    globalThis.fetch = (async () => steps[Math.min(calls++, steps.length - 1)]!()) as unknown as typeof fetch;
    return () => calls;
  }

  test("retries network errors and 5xx, then succeeds", async () => {
    const calls = script([() => { throw new TypeError("ECONNRESET"); }, () => new Response("busy", { status: 503 }), ok]);
    expect((await fetchEmbeddings("m", ["a"])).embeddings).toEqual([[1]]);
    expect(calls()).toBe(3);
  });

  test("gives up after the configured retries", async () => {
    const calls = script([() => new Response("busy", { status: 500 })]);
    expect(await fetchEmbeddings("m", ["a"]).catch(e => e)).toMatchObject({ status: 502 });
    expect(calls()).toBe(1 + upstreamOptions.retries);
  });

  for (const status of [400, 401, 402, 429]) {
    test(`does not retry ${status}`, async () => {
      const calls = script([() => new Response("{}", { status }), ok]);
      await fetchEmbeddings("m", ["a"]).catch(() => {});
      expect(calls()).toBe(1);
    });
  }

  test("does not retry malformed data (it may already be billed)", async () => {
    const calls = script([() => Response.json({ data: [item(0, "AAAA")] }), ok]);
    await fetchEmbeddings("m", ["a"]).catch(() => {});
    expect(calls()).toBe(1);
  });

  test("times out a hung call with 504 and retries it", async () => {
    const saved = upstreamOptions.timeoutMs;
    upstreamOptions.timeoutMs = 30;
    try {
      let calls = 0;
      globalThis.fetch = ((_url: string, init: RequestInit) => {
        calls++;
        return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
      }) as unknown as typeof fetch;
      const err = await fetchEmbeddings("m", ["a"]).catch(e => e);
      expect(err).toMatchObject({ status: 504, code: "upstream_timeout" });
      expect(calls).toBe(1 + upstreamOptions.retries);
    } finally {
      upstreamOptions.timeoutMs = saved;
    }
  });
});
