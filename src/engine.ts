// The part every kind of cached request shares: given the cache keys of a
// request and what the cache already holds, fetch the rest exactly once, within
// the API key's budget, and log the request. Kinds supply the lookup, the fetch
// (which validates and stores what it gets) and their own error types, and
// render the result in their own wire format.
import { db } from "./db";
import { checkBudget, reserveBudget } from "./auth";

/** What one upstream call returned: a value for every key it was given. */
export type Fetched<V> = { values: Map<string, V>; tokens: number; costUsd: number };

export type Batch<V> = {
  keyId: number;
  budgetUsd: number | null;
  /** Logged with the request. */
  kind: string;
  model: string;
  /** One cache key per input; repeated inputs repeat their key. */
  keys: string[];
  /** The entries the cache already holds. */
  cached: Map<string, V>;
  /** Fetch, validate and store the values for `keys`; throws on failure. */
  fetch: (keys: string[]) => Promise<Fetched<V>>;
  /** Misses per upstream call, and calls at a time. */
  chunkSize?: number;
  concurrency?: number;
  /** Checked once something has to be fetched; an error returned here is thrown. */
  ready?: () => unknown | null;
  /** Expected cost of fetching `keys`, held against the budget until the request is logged. */
  estimateCostUsd?: (keys: string[]) => number;
  /** Whether an error is an expected upstream failure; anything else is a bug and is rethrown. */
  isFailure: (err: unknown) => boolean;
  /** Build an expected failure, for inputs whose fetch never completed. */
  failure: (message: string) => unknown;
};

export type Outcome<V> = {
  /** A value for every key that was served: cached, fetched here or by a concurrent request. */
  values: Map<string, V>;
  /** Distinct keys fetched (and paid for) by this request. */
  fetched: number;
  /**
   * Values a concurrent request fetched for this one. That request stored them by its
   * own rules (it may have been told not to cache); a kind stores them by this one's.
   */
  shared: Map<string, V>;
  /** Distinct keys that were not cached. */
  missing: number;
  /** The first upstream failure, if any input could not be served. */
  failure: unknown | null;
};

/** Thrown before any upstream call when the key's budget is spent. */
export class BudgetExceeded extends Error {
  constructor(public readonly spent: number, public readonly reserved: number, public readonly limit: number) {
    const inProgress = reserved > 0 ? `, ~$${reserved.toFixed(6)} more for requests in progress` : "";
    super(
      `Upstream budget exceeded ($${spent.toFixed(6)} spent${inProgress} / $${limit.toFixed(2)} limit). ` +
      `Cached inputs are still served — retry with already-cached content.`,
    );
    this.name = "BudgetExceeded";
  }
}

/**
 * Run `task` over `items` with at most `limit` in flight. After the first failure
 * no new tasks start; running ones finish (their results are kept) and the first
 * error is rethrown.
 */
export async function runLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { err: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!;
      try {
        await task(item);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { err: unknown }).err;
}

/** Record one request; the usage_daily totals follow by trigger. */
export function logRequest(
  keyId: number, kind: string, model: string, inputs: number, hits: number, fetched: number, tokens = 0, costUsd = 0,
): void {
  db.run(
    `INSERT INTO requests (key_id, kind, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [keyId, kind, model, inputs, hits, fetched, tokens, costUsd],
  );
}

/**
 * Serves requests of one kind. Each engine tracks the upstream fetches in
 * progress by cache key: a request that misses on a key another request is
 * already fetching waits for that result instead of paying for its own call.
 */
export class Engine<V> {
  private readonly inflight = new Map<string, Promise<V>>();

  async run(batch: Batch<V>): Promise<Outcome<V>> {
    const { keys, cached } = batch;

    // Repeated inputs are fetched once.
    const missing = new Set(keys.filter(k => !cached.has(k)));

    // Misses another request is already fetching are joined; the rest are ours to fetch.
    const joined = new Map<string, Promise<V>>();
    const own: string[] = [];
    for (const k of missing) {
      const pending = this.inflight.get(k);
      if (pending) joined.set(k, pending);
      else own.push(k);
    }

    // The budget only matters if this request has to pay for upstream calls.
    // Calls still in flight count with their estimated cost until they are logged.
    let releaseBudget = () => {};
    if (own.length > 0) {
      const budget = checkBudget(batch.keyId, batch.budgetUsd);
      if (!budget.ok) throw new BudgetExceeded(budget.spent, budget.reserved, batch.budgetUsd!);
      const notReady = batch.ready?.();
      if (notReady) throw notReady;
      if (batch.budgetUsd !== null && batch.estimateCostUsd) {
        releaseBudget = reserveBudget(batch.keyId, batch.estimateCostUsd(own));
      }
    }

    // Claim our keys before the first await, so concurrent requests join instead of refetching.
    const claims = new Map<string, PromiseWithResolvers<V>>();
    for (const k of own) {
      const claim = Promise.withResolvers<V>();
      claim.promise.catch(() => {}); // a claim nobody joined must not become an unhandled rejection
      this.inflight.set(k, claim.promise);
      claims.set(k, claim);
    }

    const fetched = new Map<string, V>(); // fetched by this request (paid for here)
    const shared = new Map<string, V>();  // fetched by a concurrent request
    let tokens = 0;
    let costUsd = 0;
    let failure: unknown | null = null;

    const joinedDone = Promise.allSettled([...joined].map(async ([k, pending]) => {
      try {
        shared.set(k, await pending);
      } catch (err) {
        failure ??= batch.isFailure(err) ? err : batch.failure("A concurrent upstream call for this input failed");
      }
    }));

    // Each chunk is stored (by the kind's fetch) and counted as soon as it returns, and
    // the request is logged even if a later chunk fails, so nothing paid for is lost.
    try {
      const size = batch.chunkSize ?? own.length;
      const chunks: string[][] = [];
      for (let i = 0; i < own.length; i += size) chunks.push(own.slice(i, i + size));
      await runLimited(chunks, batch.concurrency ?? 1, async (chunk) => {
        const result = await batch.fetch(chunk);
        tokens += result.tokens;
        costUsd += result.costUsd;
        for (const k of chunk) {
          const value = result.values.get(k);
          if (value === undefined) continue; // left claimed; rejected below
          fetched.set(k, value);
          claims.get(k)!.resolve(value);
          claims.delete(k);
          this.inflight.delete(k);
        }
        if (chunk.some(k => claims.has(k))) {
          throw batch.failure("The upstream reply is missing results for some inputs");
        }
      });
      await joinedDone;
    } catch (err) {
      if (!batch.isFailure(err)) throw err;
      failure ??= err;
    } finally {
      // Release claims that were never fulfilled (failed or never started).
      const reason = failure ?? batch.failure("The upstream call for this input was abandoned");
      for (const [k, claim] of claims) {
        claim.reject(reason);
        this.inflight.delete(k);
      }
      // Always log, cache hits included. Inputs served from the cache or a concurrent
      // request's fetch are hits; failed ones count as neither.
      const served = keys.filter(k => cached.has(k) || fetched.has(k) || shared.has(k)).length;
      try {
        logRequest(batch.keyId, batch.kind, batch.model, keys.length, served - fetched.size, fetched.size, tokens, costUsd);
      } finally {
        // The actual cost is logged now (in the same tick), so the estimate can go.
        releaseBudget();
      }
    }

    await joinedDone;
    const values = new Map<string, V>(cached);
    for (const [k, v] of shared) values.set(k, v);
    for (const [k, v] of fetched) values.set(k, v);
    return { values, fetched: fetched.size, shared, missing: missing.size, failure };
  }
}
