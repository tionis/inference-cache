// Runner pool for immich-machine-learning backends.
// Supports first-healthy (immich default) and round-robin strategies.
// Health is determined by periodic GET /ping checks.

export type Strategy = "first-healthy" | "round-robin";

type Runner = {
  url: string;
  healthy: boolean;
};

const urls = (process.env.IMMICH_ML_URLS ?? "")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

export const strategy: Strategy =
  process.env.IMMICH_ML_STRATEGY === "round-robin" ? "round-robin" : "first-healthy";

const healthIntervalMs = parseInt(process.env.IMMICH_ML_HEALTH_INTERVAL ?? "30") * 1_000;

// All runners start as healthy so the first request doesn't fail before checks complete.
let pool: Runner[] = urls.map(url => ({ url, healthy: true }));

let rrCursor = 0;

async function checkRunner(runner: Runner): Promise<void> {
  try {
    const res = await fetch(`${runner.url}/ping`, { signal: AbortSignal.timeout(5_000) });
    runner.healthy = res.ok;
  } catch {
    runner.healthy = false;
  }
}

if (pool.length > 0) {
  for (const r of pool) checkRunner(r); // non-blocking initial check
  setInterval(() => { for (const r of pool) checkRunner(r); }, healthIntervalMs);
}

/**
 * Healthy runners in the order to try them: configured order for first-healthy,
 * rotated by one per call for round-robin. Callers fail over along the list.
 */
export function candidateRunners(): string[] {
  const healthy = pool.filter(r => r.healthy).map(r => r.url);
  if (strategy === "round-robin" && healthy.length > 0) {
    const start = rrCursor++ % healthy.length;
    return [...healthy.slice(start), ...healthy.slice(0, start)];
  }
  return healthy;
}

export function pickRunner(): string | null {
  return candidateRunners()[0] ?? null;
}

/** Take a runner out of rotation after a failed request; the next /ping brings it back. */
export function markRunnerDown(url: string): void {
  const runner = pool.find(r => r.url === url);
  if (runner) runner.healthy = false;
}

/** Replace the pool (tests only; no health checks are scheduled). */
export function setRunnersForTest(list: string[]): void {
  pool = list.map(url => ({ url, healthy: true }));
  rrCursor = 0;
}

export function hasRunners(): boolean {
  return pool.length > 0;
}

export function runnerStatus(): { url: string; healthy: boolean }[] {
  return pool.map(r => ({ url: r.url, healthy: r.healthy }));
}
