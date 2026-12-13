// Declarative API keys: MANAGED_KEYS_FILE points at a JSON array of
//   { "name": string, "key_sha256": "<64 lowercase hex>", "budget_usd"?: number | null }
// which is reconciled into api_keys on startup. Only rows with managed = 1 are
// ever modified; keys created through the admin API or dashboard are left alone.
import { db } from "./db";

export type ManagedKey = {
  name: string;
  key_sha256: string;
  budget_usd: number | null;
};

export type ReconcileReport = {
  inserted: string[];
  updated: string[];
  unchanged: string[];
  disabled: string[];
  skipped: { name: string; reason: string }[];
};

export class ManagedKeysError extends Error {}

const HASH_RE = /^[0-9a-f]{64}$/;
const ALLOWED_FIELDS = new Set(["name", "key_sha256", "budget_usd"]);

/** Parse and strictly validate the file contents. Throws ManagedKeysError on any problem. */
export function parseManagedKeys(text: string): ManagedKey[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new ManagedKeysError(`invalid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(data)) throw new ManagedKeysError("top-level value must be a JSON array");

  const names = new Set<string>();
  const hashes = new Map<string, string>();

  return data.map((entry, i) => {
    const where = `entry ${i}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ManagedKeysError(`${where}: must be an object`);
    }
    for (const field of Object.keys(entry)) {
      if (!ALLOWED_FIELDS.has(field)) throw new ManagedKeysError(`${where}: unknown field "${field}"`);
    }
    const { name, key_sha256, budget_usd } = entry as Record<string, unknown>;

    if (typeof name !== "string" || name.trim() === "") {
      throw new ManagedKeysError(`${where}: "name" must be a non-empty string`);
    }
    const label = `${where} ("${name}")`;
    if (typeof key_sha256 !== "string" || !HASH_RE.test(key_sha256)) {
      throw new ManagedKeysError(`${label}: "key_sha256" must be 64 lowercase hex characters`);
    }
    if (budget_usd !== undefined && budget_usd !== null &&
        (typeof budget_usd !== "number" || !Number.isFinite(budget_usd) || budget_usd < 0)) {
      throw new ManagedKeysError(`${label}: "budget_usd" must be a non-negative number or null`);
    }
    if (names.has(name)) throw new ManagedKeysError(`${label}: duplicate name`);
    names.add(name);
    const other = hashes.get(key_sha256);
    if (other !== undefined) throw new ManagedKeysError(`${label}: same key_sha256 as "${other}"`);
    hashes.set(key_sha256, name);

    return { name, key_sha256, budget_usd: (budget_usd as number | null | undefined) ?? null };
  });
}

/** Read and validate the file at `path`. Throws ManagedKeysError on any problem. */
export async function loadManagedKeysFile(path: string): Promise<ManagedKey[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new ManagedKeysError(`${path}: file not found`);
  let text: string;
  try {
    text = await file.text();
  } catch (err) {
    throw new ManagedKeysError(`${path}: cannot read: ${(err as Error).message}`);
  }
  try {
    return parseManagedKeys(text);
  } catch (err) {
    if (err instanceof ManagedKeysError) throw new ManagedKeysError(`${path}: ${err.message}`);
    throw err;
  }
}

type Row = { id: number; name: string; key_hash: string; budget_usd: number | null; enabled: number; managed: number };

/** Apply the declared key set to the database in one transaction. */
export function reconcileManagedKeys(keys: ManagedKey[]): ReconcileReport {
  const report: ReconcileReport = { inserted: [], updated: [], unchanged: [], disabled: [], skipped: [] };

  db.transaction(() => {
    const rows = db.query<Row, []>(
      "SELECT id, name, key_hash, budget_usd, enabled, managed FROM api_keys"
    ).all();
    const managedByName = new Map(rows.filter(r => r.managed).map(r => [r.name, r]));
    const unmanagedNames = new Set(rows.filter(r => !r.managed).map(r => r.name));
    const unmanagedHashes = new Set(rows.filter(r => !r.managed).map(r => r.key_hash));
    const declared = new Map(keys.map(k => [k.name, k]));

    // A hash may move between managed names (rename, swap). key_hash is UNIQUE,
    // so first retire every managed row's hash that the file assigns elsewhere.
    // The retired value can never equal sha256(bearer), so it authenticates nothing.
    const hashOwner = new Map(keys.map(k => [k.key_sha256, k.name]));
    for (const row of managedByName.values()) {
      const owner = hashOwner.get(row.key_hash);
      if (owner !== undefined && owner !== row.name) {
        row.key_hash = `retired:${row.id}:${row.key_hash}`;
        db.run("UPDATE api_keys SET key_hash = ? WHERE id = ?", [row.key_hash, row.id]);
      }
    }

    for (const key of keys) {
      const row = managedByName.get(key.name);
      if (!row && unmanagedNames.has(key.name)) {
        report.skipped.push({ name: key.name, reason: "name belongs to an unmanaged (dashboard/API) key" });
        continue;
      }
      if (unmanagedHashes.has(key.key_sha256)) {
        report.skipped.push({ name: key.name, reason: "key_sha256 matches an unmanaged (dashboard/API) key" });
        continue;
      }
      if (!row) {
        db.run(
          "INSERT INTO api_keys (key_hash, key_prefix, name, budget_usd, enabled, managed) VALUES (?, ?, ?, ?, 1, 1)",
          [key.key_sha256, prefixFor(key.key_sha256), key.name, key.budget_usd]
        );
        report.inserted.push(key.name);
      } else if (row.key_hash !== key.key_sha256 || row.budget_usd !== key.budget_usd || !row.enabled) {
        db.run(
          "UPDATE api_keys SET key_hash = ?, key_prefix = ?, budget_usd = ?, enabled = 1 WHERE id = ?",
          [key.key_sha256, prefixFor(key.key_sha256), key.budget_usd, row.id]
        );
        report.updated.push(key.name);
      } else {
        report.unchanged.push(key.name);
      }
    }

    // Managed keys no longer declared are disabled, never deleted, to keep their history.
    for (const row of managedByName.values()) {
      if (!declared.has(row.name) && row.enabled) {
        db.run("UPDATE api_keys SET enabled = 0 WHERE id = ?", [row.id]);
        report.disabled.push(row.name);
      }
    }
  })();

  return report;
}

function prefixFor(hash: string): string {
  return "managed:" + hash.slice(0, 8);
}

/** Startup entry point: load, reconcile and log. Throws ManagedKeysError on invalid input. */
export async function applyManagedKeysFile(path: string): Promise<ReconcileReport> {
  const keys = await loadManagedKeysFile(path);
  const report = reconcileManagedKeys(keys);
  for (const s of report.skipped) {
    console.error(`MANAGED_KEYS_FILE: skipped "${s.name}": ${s.reason}`);
  }
  console.log(
    `Managed keys (${path}): ${report.inserted.length} inserted, ${report.updated.length} updated, ` +
    `${report.unchanged.length} unchanged, ${report.disabled.length} disabled, ${report.skipped.length} skipped`
  );
  return report;
}
