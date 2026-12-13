import { describe, test, expect, beforeEach } from "bun:test";
import { Engine, BudgetExceeded } from "../src/engine";
import { db } from "../src/db";
import { hashKey } from "../src/auth";
import { resetDb } from "./setup";

class Failure extends Error {}

let keyId: number;
beforeEach(() => {
  resetDb();
  keyId = Number(db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_engine")]).lastInsertRowid);
});

const base = {
  kind: "test",
  model: "m",
  isFailure: (e: unknown) => e instanceof Failure,
  failure: (message: string) => new Failure(message),
};

const logged = () => db.query<{ input_count: number; cache_hits: number; upstream_count: number; cost_usd: number }, []>(
  "SELECT input_count, cache_hits, upstream_count, cost_usd FROM requests").all();

describe("Engine", () => {
  test("serves cached keys, fetches each missing key once, and logs repeats as hits", async () => {
    const engine = new Engine<string>();
    const fetched: string[][] = [];
    const outcome = await engine.run({
      ...base, keyId, budgetUsd: null,
      keys: ["a", "b", "b", "c"],
      cached: new Map([["a", "A"]]),
      fetch: async keys => {
        fetched.push(keys);
        return { values: new Map(keys.map(k => [k, k.toUpperCase()])), tokens: 2, costUsd: 0.5 };
      },
    });
    expect(fetched).toEqual([["b", "c"]]);
    expect([...outcome.values].sort()).toEqual([["a", "A"], ["b", "B"], ["c", "C"]]);
    expect(outcome).toMatchObject({ fetched: 2, missing: 2, failure: null });
    expect(logged()).toEqual([{ input_count: 4, cache_hits: 2, upstream_count: 2, cost_usd: 0.5 }]);
  });

  test("a reply missing a key is a failure for that key; what did come back is kept and logged", async () => {
    const engine = new Engine<string>();
    const outcome = await engine.run({
      ...base, keyId, budgetUsd: null,
      keys: ["a", "b"],
      cached: new Map(),
      fetch: async () => ({ values: new Map([["a", "A"]]), tokens: 1, costUsd: 0.25 }),
    });
    expect(outcome.failure).toBeInstanceOf(Failure);
    expect(outcome.values.get("a")).toBe("A");
    expect(outcome.values.has("b")).toBe(false);
    expect(logged()).toEqual([{ input_count: 2, cache_hits: 0, upstream_count: 1, cost_usd: 0.25 }]);
  });

  test("a spent budget stops the request before any fetch, unless everything is cached", async () => {
    db.run("UPDATE api_keys SET budget_usd = 1 WHERE id = ?", [keyId]);
    db.run("INSERT INTO requests (key_id, model, cost_usd) VALUES (?, 'm', 2)", [keyId]);
    const engine = new Engine<string>();
    let calls = 0;
    const fetch = async (keys: string[]) => { calls++; return { values: new Map(keys.map(k => [k, k])), tokens: 0, costUsd: 0 }; };
    await expect(engine.run({ ...base, keyId, budgetUsd: 1, keys: ["a"], cached: new Map(), fetch })).rejects.toBeInstanceOf(BudgetExceeded);
    const hit = await engine.run({ ...base, keyId, budgetUsd: 1, keys: ["a"], cached: new Map([["a", "A"]]), fetch });
    expect(hit.values.get("a")).toBe("A");
    expect(calls).toBe(0);
  });

  test("a concurrent request for a key that fails gets the same failure", async () => {
    const engine = new Engine<string>();
    const gate = Promise.withResolvers<void>();
    const first = engine.run({
      ...base, keyId, budgetUsd: null, keys: ["a"], cached: new Map(),
      fetch: async () => { await gate.promise; throw new Failure("upstream down"); },
    });
    const second = engine.run({
      ...base, keyId, budgetUsd: null, keys: ["a"], cached: new Map(),
      fetch: async () => { throw new Error("must not be called"); },
    });
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect((a.failure as Error).message).toBe("upstream down");
    expect(b.failure).toBe(a.failure);
  });

  test("an unexpected error is rethrown, after the request is logged", async () => {
    const engine = new Engine<string>();
    await expect(engine.run({
      ...base, keyId, budgetUsd: null, keys: ["a"], cached: new Map(),
      fetch: async () => { throw new TypeError("bug"); },
    })).rejects.toBeInstanceOf(TypeError);
    expect(logged()).toHaveLength(1);
  });
});
