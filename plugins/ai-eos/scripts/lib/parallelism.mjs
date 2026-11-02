// How many checks `check run-many` runs at once. `parallel_checks` is a number (it wins, at least 1) or
// "auto" (the default): max(2, min(8, cpus − 1)). Anything else resolves as "auto".
import os from 'node:os';

export function cpuCount() {
  try {
    const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    return Number.isFinite(n) && n > 0 ? n : 1;
  } catch {
    return 1;
  }
}

/** Pure: resolve a `parallel_checks` value against a CPU count. */
export function resolveParallelChecks(value, cpus = cpuCount()) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN);
  if (Number.isFinite(n)) return Math.max(1, Math.floor(n));
  const c = Number.isFinite(cpus) && cpus > 0 ? Math.floor(cpus) : 1;
  return Math.max(2, Math.min(8, c - 1));
}
