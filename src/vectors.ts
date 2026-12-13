// Validation for vectors received from backends, so malformed data is never cached.

/** Returns an error description, or null when `v` is a non-empty array of finite numbers. */
export function vectorProblem(v: unknown, expectedLength?: number): string | null {
  if (!Array.isArray(v)) return `expected an array of numbers, got ${v === null ? "null" : typeof v}`;
  if (v.length === 0) return "empty vector";
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== "number" || !Number.isFinite(v[i])) return `element ${i} is not a finite number`;
  }
  if (expectedLength !== undefined && v.length !== expectedLength) {
    return `expected ${expectedLength} dimensions, got ${v.length}`;
  }
  return null;
}
