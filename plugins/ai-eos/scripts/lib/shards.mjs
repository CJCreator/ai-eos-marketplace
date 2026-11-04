// Analysis fan-out (P11): split the source tree into balanced shards, one repository analyst each,
// and merge the analysts' fragments back into the engineering Markdown between fixed markers.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWrite, readText } from './io.mjs';
import { workspace } from './paths.mjs';

// Never surveyed: the AI-EOS workspace (top level only), VCS internals, dependencies and build output.
export const SHARD_EXCLUDE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '__pycache__', '.venv', 'venv', 'target', '.next',
  '.nuxt', '.pytest_cache', '.mypy_cache', '.cache', '.turbo', '.parcel-cache', '.svelte-kit', 'obj', '.gradle',
  '.dart_tool', 'tmp', '.tmp',
]);
// 1.10.0: smaller shards, more analysts at once (300 → 150 files each); the count is bounded by MAX_SHARDS and by
// the admitted capacity (`lock reserve --ids` queues analysts beyond it), no longer by max_parallel_agents − 2.
export const FILES_PER_SHARD = 150;
export const MAX_SHARDS = 16;

function excluded(rel) {
  const segs = rel.split('/');
  if (segs[0] === 'engineering') return true;
  return segs.slice(0, -1).some((s) => SHARD_EXCLUDE_DIRS.has(s));
}

function gitFiles(root) {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0 || r.error) return null;
  // --cached lists files deleted from the working tree too; a survey only covers files that exist.
  return [...new Set(r.stdout.split('\0').filter(Boolean))].filter((f) => fs.existsSync(path.join(root, f)));
}

function walkFiles(root) {
  const out = [];
  const visit = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SHARD_EXCLUDE_DIRS.has(e.name) || (!rel && e.name === 'engineering')) continue;
        visit(path.join(dir, e.name), r);
      } else if (e.isFile()) out.push(r);
    }
  };
  visit(root, '');
  return out;
}

/** Project-relative POSIX paths of the source files to survey (git ls-files in a git repo, else a walk). */
export function sourceFiles(root) {
  const inGit = fs.existsSync(path.join(root, '.git'));
  const listed = inGit ? gitFiles(root) : null;
  return (listed ?? walkFiles(root)).map((f) => f.replace(/\\/g, '/')).filter((f) => !excluded(f)).sort();
}

/** The most shards a default split makes: `AIEOS_MAX_SHARDS` (a positive integer) when set, else MAX_SHARDS. */
export function shardCap(env = process.env) {
  const n = Number(env?.AIEOS_MAX_SHARDS);
  return Number.isInteger(n) && n >= 1 ? n : MAX_SHARDS;
}

/**
 * Default shard count: max(1, min(cap, ceil(files / 150))) with cap = shardCap() (16, or `AIEOS_MAX_SHARDS`).
 * The second argument (max_parallel_agents) is kept for callers but no longer bounds it: analysts beyond the admitted capacity wait in the reservation queue.
 * An explicit `aieos analyze shards --max N` still wins over this default.
 */
export function defaultShardCount(fileCount, _maxParallelAgents, { cap = shardCap() } = {}) {
  return Math.max(1, Math.min(cap, Math.ceil((Number(fileCount) || 0) / FILES_PER_SHARD)));
}

/** Group files by top-level directory; root-level files form the group `*`. */
function groupBy(files, prefix) {
  const groups = new Map();
  for (const f of files) {
    const rest = prefix ? f.slice(prefix.length + 1) : f;
    const slash = rest.indexOf('/');
    const glob = slash === -1 ? (prefix ? `${prefix}/*` : '*') : `${prefix ? `${prefix}/` : ''}${rest.slice(0, slash)}/**`;
    if (!groups.has(glob)) groups.set(glob, []);
    groups.get(glob).push(f);
  }
  return [...groups].map(([glob, members]) => ({ glob, members }));
}

/**
 * Split files into at most `max` shards of similar size. Groups are top-level directories; a directory
 * holding more than one shard's share of the files is split one level deeper. Groups are then placed
 * largest first on the smallest shard (LPT). Every file lands in exactly one shard.
 * @returns {{ files: number, shards: Array<{ id: string, globs: string[], files: number, members: string[] }> }}
 */
export function computeShards(files, max) {
  const n = Math.max(1, Math.floor(Number(max) || 1));
  if (!files.length) return { files: 0, shards: [] };
  const target = files.length / n;
  const groups = [];
  for (const g of groupBy(files, '')) {
    if (n > 1 && g.members.length > target && g.glob.endsWith('/**')) {
      const sub = groupBy(g.members, g.glob.slice(0, -3));
      if (sub.length > 1) {
        groups.push(...sub);
        continue;
      }
    }
    groups.push(g);
  }
  groups.sort((a, b) => b.members.length - a.members.length || a.glob.localeCompare(b.glob));
  const count = Math.min(n, groups.length);
  const bins = Array.from({ length: count }, () => ({ globs: [], members: [] }));
  for (const g of groups) {
    let best = bins[0];
    for (const b of bins) if (b.members.length < best.members.length) best = b;
    best.globs.push(g.glob);
    best.members.push(...g.members);
  }
  for (const b of bins) {
    b.globs.sort();
    b.members.sort();
  }
  bins.sort((a, b) => a.globs[0].localeCompare(b.globs[0]));
  return {
    files: files.length,
    shards: bins.map((b, i) => ({ id: `S${i + 1}`, globs: b.globs, files: b.members.length, members: b.members })),
  };
}

// ---------------------------------------------------------------- fragment merge

export const MERGE_KINDS = {
  survey: { prefix: 'REPO', file: 'repo-analysis.md', marker: 'survey' },
  requirements: { prefix: 'REQAN', file: 'requirements.md', marker: 'requirements' },
};

export const analysisDir = (root) => `${workspace(root).dot}/analysis`;
const startMarker = (m) => `<!-- ai-eos:${m}:start -->`;
const endMarker = (m) => `<!-- ai-eos:${m}:end -->`;

/** Fragment files of one kind, sorted by task number: [{ task_id, file, text }]. */
export function loadFragments(root, kind) {
  const spec = MERGE_KINDS[kind];
  const dir = analysisDir(root);
  if (!fs.existsSync(dir)) return [];
  const re = new RegExp(`^(${spec.prefix}-(\\d{3,}))\\.md$`);
  return fs.readdirSync(dir)
    .map((f) => re.exec(f))
    .filter(Boolean)
    .sort((a, b) => Number(a[2]) - Number(b[2]) || a[1].localeCompare(b[1]))
    .map((m) => ({ task_id: m[1], file: `${dir}/${m[0]}`, text: readText(`${dir}/${m[0]}`, '') }));
}

/**
 * Replace the region between the kind's start/end markers with `body` (markers appended when missing).
 * Text outside the markers is untouched. Throws on a malformed pair.
 */
export function replaceRegion(text, marker, body) {
  const s = startMarker(marker);
  const e = endMarker(marker);
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const block = `${s}${nl}${body.replace(/\r?\n/g, nl).trim()}${nl}${e}`;
  const i = text.indexOf(s);
  const j = text.indexOf(e);
  if (i === -1 && j === -1) {
    const prefix = text === '' || text.endsWith('\n') ? text : text + nl;
    return `${prefix}${prefix ? nl : ''}${block}${nl}`;
  }
  if (i === -1 || j === -1 || j < i || text.indexOf(s, i + 1) !== -1 || text.indexOf(e, j + 1) !== -1) {
    throw new Error(`malformed markers: expected exactly one ${s} before one ${e}`);
  }
  return text.slice(0, i) + block + text.slice(j + e.length);
}

/**
 * Merge the fragments of one kind into its Markdown file. Idempotent.
 * @returns {{ kind, file, fragments: string[], changed: boolean }}
 */
export function mergeFragments(root, kind) {
  const spec = MERGE_KINDS[kind];
  const fragments = loadFragments(root, kind);
  const target = workspace(root).md(spec.file);
  const rel = `engineering/${spec.file}`;
  if (!fragments.length) return { kind, file: rel, fragments: [], changed: false };
  const body = fragments.map((f) => `<!-- ${f.task_id} -->\n${String(f.text).replace(/\r\n/g, '\n').trim()}`).join('\n\n');
  const current = readText(target, '') ?? '';
  const next = replaceRegion(current, spec.marker, body);
  if (next !== current) atomicWrite(target, next);
  return { kind, file: rel, fragments: fragments.map((f) => f.task_id), changed: next !== current };
}
