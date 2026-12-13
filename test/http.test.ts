import { describe, test, expect } from "bun:test";
import { guard, withCors, preflight } from "../src/http";

const req = () => new Request("http://localhost/v1/embeddings", { method: "POST" });

describe("guard", () => {
  test("adds CORS headers to a normal response", async () => {
    const res = await guard(() => Response.json({ ok: true }, { status: 201 }))(req());
    expect(res.status).toBe(201);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ ok: true });
  });

  test("turns a thrown exception into a JSON 500 with CORS, without leaking details", async () => {
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    try {
      const res = await guard(async () => { throw new Error("secret detail /home/x"); })(req());
      expect(res.status).toBe(500);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("content-type")).toContain("application/json");
      const text = await res.text();
      expect(text).not.toContain("secret detail");
      expect(JSON.parse(text)).toEqual({ error: "Internal server error" });
      expect(errors).toHaveLength(1);
    } finally {
      console.error = orig;
    }
  });

  test("uses a custom error body when given", async () => {
    const orig = console.error;
    console.error = () => {};
    try {
      const res = await guard(() => { throw new Error("x"); }, () => Response.json({ custom: 1 }, { status: 500 }))(req());
      expect(await res.json()).toEqual({ custom: 1 });
    } finally {
      console.error = orig;
    }
  });
});

describe("CORS helpers", () => {
  test("exposes the headers clients need to read", () => {
    const expose = withCors(new Response("")).headers.get("access-control-expose-headers")!;
    for (const h of ["Retry-After", "X-Cache-Hits", "X-Cache-Misses"]) expect(expose).toContain(h);
  });

  test("preflight is a 204 with CORS", () => {
    const res = preflight();
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
  });
});

describe("API reference", () => {
  test("/docs.md is built from the README and covers the current API", async () => {
    const { handleDocs } = await import("../src/docs");
    const text = await handleDocs().text();
    for (const s of ["/v1/embeddings", "/api/alpha/decisions", "/api/alpha/extractions", "no-store", "/v1/cache/check", "/v1/cache/lookup", "/ml/predict", "upstream_rate_limited", "dimensions", "MANAGED_KEYS_FILE"]) {
      expect(text).toContain(s);
    }
  });

  test("/openapi.json lists every route", async () => {
    const { handleOpenApi } = await import("../src/docs");
    const spec = await handleOpenApi(new Request("http://x/openapi.json")).json() as { paths: Record<string, unknown> };
    for (const p of ["/v1/embeddings", "/api/alpha/decisions", "/alpha/decisions", "/api/v1/systemone", "/api/alpha/extractions", "/v1/cache/lookup", "/v1/cache/check", "/ml/predict", "/admin/cache/delete", "/health"]) {
      expect(Object.keys(spec.paths)).toContain(p);
    }
  });
});

describe("/health", () => {
  test("answers ok while the database is reachable", async () => {
    const { handleHealth } = await import("../src/health");
    const res = handleHealth();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("answers 503 when the database fails", async () => {
    const { handleHealth } = await import("../src/health");
    const { db } = await import("../src/db");
    const original = db.query;
    db.query = (() => { throw new Error("disk I/O error"); }) as typeof db.query;
    try {
      const res = handleHealth();
      expect(res.status).toBe(503);
      expect((await res.json() as { status: string }).status).toBe("error");
    } finally {
      db.query = original;
    }
  });
});
