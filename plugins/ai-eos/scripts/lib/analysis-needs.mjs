// `aieos analyze needs --kind architecture` (1.10.0): is the architecture analyst worth dispatching?
//
// Every /ai-eos:go used to dispatch it again, although setup (or an earlier run) had already described the system
// and nothing structural changed since. The survey records the commit it analysed (the orchestrator writes
// `Analysed commit: <sha>` into the survey's Summary, outside the survey markers; a hidden
// `<!-- ai-eos:survey-commit: <sha> -->` is read too). This is the refresh-mode freshness rule of /ai-eos:setup made
// executable: architecture.md is current when it exists, is not the template, and no source file changed (committed,
// staged, modified or untracked) since that commit. Documentation, tests and engineering/ do not count.
// Anything that cannot be determined (no git, no recorded commit, an unknown commit) means needed = true.
import { spawnSync } from 'node:child_process';
import { readText } from './io.mjs';
import { toPosix, workspace } from './paths.mjs';
import { SHARD_EXCLUDE_DIRS } from './shards.mjs';

export const NEEDS_KINDS = ['architecture'];

const SURVEY_REGION = /<!-- ai-eos:survey:start -->[\s\S]*?<!-- ai-eos:survey:end -->/;
const COMMIT_MARKER = /<!--\s*ai-eos:survey-commit:\s*([0-9a-f]{7,40})\s*-->/i;
const COMMIT_PROSE = /\b(?:analy[sz]ed|surveyed)\s+(?:at\s+)?(?:git\s+)?(?:commit|sha|revision|head)\b[^0-9a-f\n]{0,12}([0-9a-f]{7,40})\b/i;
// Text only the template contains: an architecture.md that still has them was never written by the analyst.
const TEMPLATE_MARKERS = ['_System purpose, users, external systems._', '%% Replace with the actual components and their dependencies.'];

const DOC_FILE = /\.(md|mdx|markdown|rst|txt|adoc)$/i;
const DOC_DIR = /^(docs?|documentation)\//i;
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?|e2e|__mocks__)\//i;
const TEST_FILE = /\.(test|spec)\.[a-z0-9]+$/i;

/** The commit a survey records, or null: the hidden marker first, then `Analysed commit: <sha>` outside the survey region. */
export function recordedSurveyCommit(text) {
  const body = String(text ?? '');
  const marker = COMMIT_MARKER.exec(body);
  if (marker) return marker[1];
  const prose = COMMIT_PROSE.exec(body.replace(SURVEY_REGION, ''));
  return prose ? prose[1] : null;
}

/** A change that cannot alter the architecture description: documentation, tests, engineering/ and build output. */
export function isIgnoredChange(rel) {
  const p = toPosix(rel);
  const segs = p.split('/');
  if (segs[0] === 'engineering' || segs.slice(0, -1).some((s) => SHARD_EXCLUDE_DIRS.has(s))) return true;
  return DOC_FILE.test(p) || DOC_DIR.test(p) || TEST_DIR.test(p) || TEST_FILE.test(p);
}

function git(root, args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
}

/** Files differing from `sha` in the working tree: committed, staged and modified, plus untracked (not ignored). null when git cannot tell. */
function changedSince(root, sha) {
  const diff = git(root, ['diff', '--name-only', '--relative', '-z', sha, '--', '.']);
  const untracked = git(root, ['ls-files', '-o', '--exclude-standard', '-z']);
  if (diff.status !== 0 || untracked.status !== 0) return null;
  return [...new Set([...diff.stdout.split('\0'), ...untracked.stdout.split('\0')].filter(Boolean).map(toPosix))].sort();
}

/**
 * Does the project need the architecture analyst? Returns { kind: 'architecture', needed, reason, survey_commit,
 * changed }, where `changed` lists the source files changed since the surveyed commit (capped at 20).
 */
export function architectureNeeds(root) {
  const ws = workspace(root);
  const base = { kind: 'architecture', survey_commit: null, changed: [] };
  const needed = (reason, extra = {}) => ({ ...base, ...extra, needed: true, reason });

  const architecture = readText(ws.md('architecture.md'), null);
  if (architecture === null || !architecture.trim()) return needed('engineering/architecture.md does not exist');
  if (TEMPLATE_MARKERS.some((m) => architecture.includes(m))) return needed('engineering/architecture.md is still the template');

  const survey = readText(ws.md('repo-analysis.md'), '') ?? '';
  if (!SURVEY_REGION.test(survey)) return needed('freshness cannot be determined: repo-analysis.md holds no survey');
  const sha = recordedSurveyCommit(survey);
  if (!sha) return needed('freshness cannot be determined: the survey records no analysed commit (`Analysed commit: <sha>`)');

  const known = git(root, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]);
  if (known.status !== 0) {
    return needed(`freshness cannot be determined: the surveyed commit ${sha.slice(0, 12)} is not in this repository`, { survey_commit: sha });
  }
  const changed = changedSince(root, sha);
  if (changed === null) return needed('freshness cannot be determined: git could not list the changes', { survey_commit: sha });

  const source = changed.filter((f) => !isIgnoredChange(f));
  const short = sha.slice(0, 7);
  if (source.length) {
    const shown = source.slice(0, 5).join(', ');
    return needed(`${source.length} source file(s) changed since the surveyed commit ${short}: ${shown}${source.length > 5 ? ', …' : ''}`, { survey_commit: sha, changed: source.slice(0, 20) });
  }
  return {
    ...base, survey_commit: sha, needed: false,
    reason: `engineering/architecture.md exists and no source file changed since the surveyed commit ${short} (documentation, tests and engineering/ are ignored)`,
  };
}
