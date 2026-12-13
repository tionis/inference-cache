import { describe, test, expect, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { migrate } from "../src/db";
import { convertVectors, VECTOR_FORMAT_VERSION } from "../src/convert-vectors";
import { fromBlob, cacheKey } from "../src/cache";
import { hashKey } from "../src/auth";

const root = new URL("..", import.meta.url).pathname;

/** A database as version 2 left it: vectors as JSON text, user_version 2. */
function oldDatabase(path = ":memory:"): Database {
  const d = new Database(path);
  d.run("PRAGMA journal_mode = WAL");
  d.run(`CREATE TABLE api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,
    name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, budget_usd REAL,
    managed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  d.run(`CREATE TABLE requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    model TEXT NOT NULL, input_count INTEGER NOT NULL DEFAULT 1, cache_hits INTEGER NOT NULL DEFAULT 0,
    upstream_count INTEGER NOT NULL DEFAULT 0, upstream_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  d.run(`CREATE TABLE embeddings_cache (
    cache_key TEXT PRIMARY KEY, model TEXT NOT NULL, embedding BLOB NOT NULL,
    tokens INTEGER NOT NULL DEFAULT 0, hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), last_hit TEXT)`);
  migrate(d);
  d.run("PRAGMA user_version = 2");
  return d;
}

const entries = (d: Database) =>
  d.query<{ cache_key: string; embedding: Uint8Array | string }, []>("SELECT cache_key, embedding FROM embeddings_cache ORDER BY cache_key").all();

describe("convertVectors", () => {
  test("turns JSON text into float32 BLOBs, drops unreadable entries and keeps the totals right", () => {
    const d = oldDatabase();
    const insert = d.prepare("INSERT INTO embeddings_cache (cache_key, model, embedding, tokens) VALUES (?, ?, ?, ?)");
    insert.run("a", "m", "[0.5,-1.25,3]", 2);
    insert.run("b", "m", JSON.stringify([0.1, 0.2]), 3);
    insert.run("bad", "m", "[1,\"x\"]", 4);
    insert.run("broken", "n", "not json", 5);
    d.run("INSERT INTO cache_hits (cache_key, hit_count, last_hit) VALUES ('a', 2, 'x'), ('bad', 1, 'x')");

    const logs: string[] = [];
    expect(convertVectors(d, m => logs.push(m))).toEqual({ converted: 2, dropped: 2 });

    const rows = entries(d);
    expect(rows.map(r => r.cache_key)).toEqual(["a", "b"]);
    expect(rows.every(r => r.embedding instanceof Uint8Array)).toBe(true);
    expect(Array.from(fromBlob(rows[0]!.embedding as Uint8Array))).toEqual([0.5, -1.25, 3]);
    expect(Array.from(fromBlob(rows[1]!.embedding as Uint8Array))).toEqual(Array.from(Float32Array.from([0.1, 0.2])));
    expect(d.query("SELECT model, entries, tokens, hits FROM cache_stats").all()).toEqual([
      { model: "m", entries: 2, tokens: 5, hits: 2 },
    ]);
    // the dropped entry's hit row went with it
    expect(d.query("SELECT cache_key FROM cache_hits ORDER BY cache_key").values()).toEqual([["a"]]);
    expect((d.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(VECTOR_FORMAT_VERSION);

    // Running it again changes nothing.
    expect(convertVectors(d)).toEqual({ converted: 0, dropped: 0 });
  });
});

describe("offline conversion, end to end", () => {
  const dir = mkdtempSync(join(tmpdir(), "convert-vectors-"));
  const path = join(dir, "data.db");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const env = { ...process.env, DB_PATH: path, ADMIN_KEY: "admin", OPENROUTER_API_KEY: "k", PORT: "0" };
  const run = async (args: string[], extraEnv: Record<string, string> = {}) => {
    const p = Bun.spawn(["bun", ...args], { cwd: root, env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe" });
    const code = await p.exited;
    return { code, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
  };

  test("the server refuses old vectors; convert-vectors converts them and the server serves them", async () => {
    const MODEL = "openai/text-embedding-3-small";
    {
      const d = oldDatabase(path);
      d.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_test")]);
      d.run("INSERT INTO embeddings_cache (cache_key, model, embedding, tokens) VALUES (?, ?, ?, 1)",
        [cacheKey(MODEL, "hello"), MODEL, JSON.stringify([0.1, -0.5])]);
      d.close();
    }

    const refused = await run(["run", "src/index.ts"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("convert-vectors");

    // Refuses while another connection has the database open.
    const holder = new Database(path);
    holder.query("SELECT 1 FROM api_keys").get();
    const busy = await run(["run", "src/convert-vectors.ts"]);
    holder.close();
    expect(busy.code).toBe(1);
    expect(busy.err).toContain("Stop the server first");

    const converted = await run(["run", "src/convert-vectors.ts"]);
    expect(converted.code).toBe(0);
    expect(converted.out).toContain("Converted 1 vectors, dropped 0");
    expect((await run(["run", "src/convert-vectors.ts"])).out).toContain("nothing to do");

    // Now the server starts and answers from the converted cache.
    const port = 20000 + Math.floor(Math.random() * 20000);
    const server = Bun.spawn(["bun", "run", "src/index.ts"], { cwd: root, env: { ...env, PORT: String(port) }, stdout: "pipe", stderr: "pipe" });
    try {
      let res: Response | undefined;
      for (let i = 0; i < 50 && !res; i++) {
        res = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, {
          method: "POST",
          headers: { Authorization: "Bearer emb_test", "Content-Type": "application/json" },
          body: JSON.stringify({ model: MODEL, input: "hello" }),
        }).catch(async () => { await Bun.sleep(100); return undefined; });
      }
      expect(res!.status).toBe(200);
      expect(res!.headers.get("x-cache-hits")).toBe("1");
      expect(((await res!.json()) as any).data[0].embedding).toEqual(Array.from(Float32Array.from([0.1, -0.5])));
    } finally {
      server.kill();
      await server.exited;
    }
  }, 30_000);
});
