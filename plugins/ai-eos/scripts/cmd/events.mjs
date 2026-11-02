import { UsageError } from '../lib/errors.mjs';
import { readEvents } from '../lib/events.mjs';

const USAGE = 'Usage: aieos events list [--last N] [--type t1,t2] [--since SEQ] [--json] · aieos events tail';

/** One line per event: `ts seq type key=value …` (ts, seq and type are not repeated as fields). */
export function formatEvent(e) {
  const fields = Object.entries(e)
    .filter(([k, v]) => !['ts', 'seq', 'type'].includes(k) && v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'string' ? (/\s/.test(v) ? JSON.stringify(v) : v) : JSON.stringify(v)}`);
  return `${e.ts} ${String(e.seq).padStart(5)} ${e.type.padEnd(9)} ${fields.join(' ')}`.trimEnd();
}

export async function run({ root, args, flags, out }) {
  const [sub = 'list'] = args;
  if (!['list', 'tail'].includes(sub)) throw new UsageError(USAGE);
  const last = sub === 'tail' ? 20 : flags.last !== undefined ? Number(flags.last) : null;
  if (last !== null && (!Number.isInteger(last) || last < 1)) throw new UsageError('--last takes a positive integer');
  const since = flags.since !== undefined ? Number(flags.since) : 0;
  if (!Number.isInteger(since) || since < 0) throw new UsageError('--since takes a sequence number');
  const types = flags.type && flags.type !== true ? String(flags.type).split(',').map((t) => t.trim()).filter(Boolean) : null;
  const events = readEvents(root, { since, types, last });
  out.print(events.map(formatEvent).join('\n') || 'No events recorded yet.', { events });
  return 0;
}
