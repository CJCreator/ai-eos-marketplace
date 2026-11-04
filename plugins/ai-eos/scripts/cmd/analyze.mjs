// `aieos analyze shards|merge|needs`: analysis fan-out (P11). Shards and needs are read-only (any actor);
// merge rewrites the region between markers in repo-analysis.md / requirements.md (orchestrator only).
import { architectureNeeds, NEEDS_KINDS } from '../lib/analysis-needs.mjs';
import { loadConfig } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { computeShards, defaultShardCount, MERGE_KINDS, mergeFragments, sourceFiles } from '../lib/shards.mjs';

const USAGE = 'Usage: aieos analyze shards [--max N] [--json] · aieos analyze merge [--kind survey|requirements] [--json] · aieos analyze needs [--kind architecture] [--json]';

export async function run({ root, args, flags, out }) {
  const [sub = 'shards'] = args;
  if (sub === 'shards') {
    let max = null;
    if (flags.max !== undefined) {
      max = Number(flags.max);
      if (!Number.isInteger(max) || max < 1) throw new UsageError(`--max must be a positive integer\n${USAGE}`);
    }
    const files = sourceFiles(root);
    const n = max ?? defaultShardCount(files.length, loadConfig(root).config.max_parallel_agents);
    const { shards } = computeShards(files, n);
    const data = { files: files.length, max: n, shards: shards.map(({ id, globs, files: count }) => ({ id, globs, files: count })) };
    const lines = [
      `${files.length} source file(s) in ${shards.length} shard(s) (max ${n}):`,
      ...shards.map((s) => `  ${s.id}  ${String(s.files).padStart(5)} file(s)  ${s.globs.join(', ')}`),
    ];
    out.print(lines.join('\n'), data);
    return 0;
  }
  if (sub === 'needs') {
    // Read-only: is the analyst of this kind worth dispatching? needed = false only when the artifact exists and is current.
    const kind = flags.kind === undefined ? 'architecture' : String(flags.kind).toLowerCase();
    if (!NEEDS_KINDS.includes(kind)) throw new UsageError(`--kind must be one of: ${NEEDS_KINDS.join(', ')}\n${USAGE}`);
    const result = architectureNeeds(root);
    out.print(`${result.needed ? 'needed' : 'not needed'}: ${result.reason}`, { ok: true, ...result });
    return 0;
  }
  if (sub === 'merge') {
    const kind = flags.kind === undefined ? 'survey' : String(flags.kind).toLowerCase();
    if (!MERGE_KINDS[kind]) throw new UsageError(`--kind must be one of: ${Object.keys(MERGE_KINDS).join(', ')}\n${USAGE}`);
    let result;
    try {
      result = mergeFragments(root, kind);
    } catch (err) {
      throw new RuleError(`Cannot merge into engineering/${MERGE_KINDS[kind].file}: ${err.message}`);
    }
    if (!result.fragments.length) {
      throw new RuleError(`No ${kind} fragments: expected engineering/.ai-eos/analysis/${MERGE_KINDS[kind].prefix}-NNN.md`);
    }
    const marker = MERGE_KINDS[kind].marker;
    out.print(
      `${result.changed ? 'Merged' : 'Unchanged:'} ${result.fragments.length} fragment(s) (${result.fragments.join(', ')}) into ${result.file} between <!-- ai-eos:${marker}:start/end -->`,
      { ok: true, ...result },
    );
    return 0;
  }
  throw new UsageError(USAGE);
}
