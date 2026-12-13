import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { handleMlPredict, runnerOptions } from "../src/kinds/clip";
import { setRunnersForTest, candidateRunners } from "../src/runners";
import { db } from "../src/db";
import { hashKey } from "../src/auth";
import { resetDb } from "./setup";
import { fromBlob } from "../src/cache";

// Two fake immich runners; each replies according to its scripted mode.
type Mode = "ok" | "500" | "400" | "html" | "badclip" | "stringclip" | "hang";
const modes: Record<string, Mode> = { A: "ok", B: "ok" };
const seen: Record<string, number> = { A: 0, B: 0 };
const servers = ["A", "B"].map(name => Bun.serve({
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname === "/ping") return new Response("pong");
    seen[name]!++;
    const form = await req.formData();
    const entries = JSON.parse(form.get("entries") as string);
    switch (modes[name]) {
      case "500": return new Response("boom", { status: 500 });
      case "400": return Response.json({ detail: "bad model" }, { status: 400 });
      case "html": return new Response("<html>oops</html>");
      case "badclip": return Response.json({ clip: 42 });
      case "stringclip": return Response.json({ clip: JSON.stringify([name === "A" ? 1 : 2, 0.5]) });
      case "hang": await Bun.sleep(1000); break;
    }
    if (!entries.clip) return Response.json({ "facial-recognition": [], imageHeight: 1, imageWidth: 1 });
    return Response.json({ clip: [name === "A" ? 1 : 2, 0.5] });
  },
}));
const [A, B] = servers.map(s => `http://localhost:${s.port}`) as [string, string];
afterAll(() => servers.forEach(s => s.stop(true)));

let n = 0;
function predict(entries: object, text = `text ${n++}`) {
  const fd = new FormData();
  fd.append("entries", JSON.stringify(entries));
  fd.append("text", text);
  return handleMlPredict(new Request("http://x/ml/predict", { method: "POST", headers: { Authorization: "Bearer emb_ml" }, body: fd }));
}
const clipText = { clip: { textual: { modelName: "clipm" } } };

beforeEach(() => {
  resetDb();
  db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_ml")]);
  setRunnersForTest([A, B]);
  modes.A = "ok"; modes.B = "ok"; seen.A = 0; seen.B = 0;
});

/** Cached vectors as JSON text, decoded from their float32 BLOBs. */
const cachedRows = () => db.query<{ embedding: Uint8Array }, []>("SELECT embedding FROM embeddings_cache").all()
  .map(r => JSON.stringify(Array.from(fromBlob(r.embedding))));

describe("/ml/predict", () => {
  test("serves from the first healthy runner and caches the vector", async () => {
    const res = await predict(clipText, "cat");
    expect(await res.json()).toEqual({ clip: [1, 0.5] });
    const again = await predict(clipText, "cat");
    expect(await again.json()).toEqual({ clip: [1, 0.5] });
    expect(seen).toEqual({ A: 1, B: 0 });
  });

  test("concurrent requests for the same input share one runner call", async () => {
    const [a, b] = await Promise.all([predict(clipText, "dog"), predict(clipText, "dog")]);
    expect(await a.json()).toEqual({ clip: [1, 0.5] });
    expect(await b.json()).toEqual({ clip: [1, 0.5] });
    expect(seen).toEqual({ A: 1, B: 0 });
    const logged = db.query<{ hits: number; fetched: number }, []>(
      "SELECT SUM(cache_hits) AS hits, SUM(upstream_count) AS fetched FROM requests").get();
    expect(logged).toEqual({ hits: 1, fetched: 1 });
  });

  for (const mode of ["500", "html", "badclip"] as const) {
    test(`fails over when a runner replies ${mode}, marking it down, and caches nothing bad`, async () => {
      modes.A = mode;
      const res = await predict(clipText);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ clip: [2, 0.5] });
      expect(candidateRunners()).toEqual([B]);
      expect(cachedRows()).toEqual(["[2,0.5]"]);
    });
  }

  test("fails over on a timeout", async () => {
    const saved = runnerOptions.timeoutMs;
    runnerOptions.timeoutMs = 50;
    try {
      modes.A = "hang";
      const res = await predict(clipText);
      expect(await res.json()).toEqual({ clip: [2, 0.5] });
    } finally {
      runnerOptions.timeoutMs = saved;
    }
  });

  test("returns 502 when every runner fails, and caches nothing", async () => {
    modes.A = "500"; modes.B = "badclip";
    const res = await predict(clipText);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/unusable clip/);
    expect(cachedRows()).toEqual([]);
  });

  test("returns 503 when no runner is healthy", async () => {
    setRunnersForTest([]);
    expect((await predict(clipText)).status).toBe(503);
  });

  test("a runner 4xx is the request's fault: 400, no failover", async () => {
    modes.A = "400";
    const res = await predict(clipText);
    expect(res.status).toBe(400);
    expect(seen.B).toBe(0);
    expect(candidateRunners()).toEqual([A, B]);
  });

  test("accepts clip vectors sent as a JSON string", async () => {
    modes.A = "stringclip";
    expect((await predict(clipText)).status).toBe(200);
    expect(cachedRows()).toEqual(["[1,0.5]"]);
  });

  test("passes non-CLIP tasks through uncached", async () => {
    const entries = { "facial-recognition": { detection: { modelName: "buffalo_l" } } };
    const res = await predict(entries);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ "facial-recognition": [], imageHeight: 1, imageWidth: 1 });
    expect(cachedRows()).toEqual([]);
    expect(db.query("SELECT model, upstream_count FROM requests").get()).toEqual({ model: "immich:facial-recognition", upstream_count: 1 });
  });

  test("rejects a clip entry without modelName", async () => {
    expect((await predict({ clip: { textual: {} } })).status).toBe(400);
  });
});
