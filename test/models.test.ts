import { test, expect, beforeEach, afterAll } from "bun:test";
import { handleModels, clearModelListings } from "../src/models";

const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });

let calls: string[] = [];
let respond: (url: string) => Response;
const model = (id: string, endpoints?: string[]) => ({ id, ...(endpoints ? { endpoints } : {}) });

function listingFor(url: string): Response {
  const q = new URL(url).searchParams.get("output_modalities");
  if (q === "embeddings") return Response.json({ data: [model("qwen/qwen3-embedding-8b")], total_count: 1 });
  if (q === "decisions") return Response.json({ data: [model("typesafe/jev-1.14", ["/api/alpha/decisions"]), model("cloudflare/clairic", ["/api/alpha/extractions"])], total_count: 2 });
  if (q === "bogus") return Response.json({ error: { message: "Invalid output_modalities value" } }, { status: 400 });
  return Response.json({ data: [model("x/text")], total_count: 1 });
}

beforeEach(() => {
  clearModelListings();
  calls = [];
  respond = listingFor;
  (globalThis as { fetch: unknown }).fetch = async (url: string) => { calls.push(url); return respond(url); };
});

const get = (q = "") => handleModels(new Request(`http://x/v1/models${q}`));

test("without a query: the embedding, decision and extraction models, plus the bare OpenAI names", async () => {
  const res = await get();
  expect(res.status).toBe(200);
  const ids = ((await res.json()) as { data: { id: string }[] }).data.map(m => m.id);
  expect(ids).toEqual(["qwen/qwen3-embedding-8b", "typesafe/jev-1.14", "cloudflare/clairic",
    "text-embedding-ada-002", "text-embedding-3-small", "text-embedding-3-large"]);
});

test("a query is OpenRouter's answer to it, kept for an hour", async () => {
  const body = await (await get("?output_modalities=decisions")).json() as { data: unknown[]; total_count: number };
  expect(body.total_count).toBe(2);
  await get("?output_modalities=decisions");
  expect(calls).toEqual(["https://openrouter.ai/api/v1/models?output_modalities=decisions"]);
});

test("OpenRouter's refusal of a query is passed back", async () => {
  const res = await get("?output_modalities=bogus");
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).error.message).toContain("Invalid");
});

test("an OpenRouter outage is a 502 without a kept listing", async () => {
  respond = () => new Response("down", { status: 503 });
  const res = await get("?output_modalities=embeddings");
  expect(res.status).toBe(502);
  expect(((await res.json()) as any).error.type).toBe("upstream_error");
});
