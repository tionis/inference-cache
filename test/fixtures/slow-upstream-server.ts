// Runs the real server with OpenRouter replaced by a fake that answers after
// UPSTREAM_DELAY_MS, for testing shutdown in a separate process.
const realFetch = globalThis.fetch;
(globalThis as { fetch: unknown }).fetch = async (input: string | Request | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://openrouter.ai")) return realFetch(input, init);
  await Bun.sleep(parseInt(process.env.UPSTREAM_DELAY_MS ?? "1000"));
  return Response.json({ data: [{ index: 0, embedding: [1, 2] }], usage: { cost: 0.01 } });
};

const { db } = await import("../../src/db");
const { hashKey } = await import("../../src/auth");
db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'emb_', 'shutdown')", [hashKey("emb_shutdown")]);
await import("../../src/index");
