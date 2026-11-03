// Drift guard (1.9.1): retired slash commands and typed approval verbs must not be taught as entry points or
// approvals. Only /ai-eos:setup, go, decide, status and release exist; everything else records nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/ai-eos');
const ROOTS = ['hooks', 'templates', 'schemas', 'agents', 'skills', 'scripts'];

const RETIRED = [
  /\/ai-eos:(analyze|plan|run|review|verify|ship)\b/i,
  /\b(plan approve|release approve|verify reopen|verify unblock|review accept)\b/i,
];

// Each entry: a path (or prefix ending in /) relative to plugins/ai-eos, and why it may still name a retired command.
const ALLOWLIST = [
  // Hook that answers the retired verbs with a hint; it must name them to explain they are retired.
  ['hooks/scripts/prompt-expansion.mjs', 'retired-verb hint messages'],
  // Skills that document the retirement itself ("retired since 1.9: the hook records nothing").
  ['skills/decide/SKILL.md', 'migration note: lists the retired 1.7 verbs'],
  ['skills/plan/SKILL.md', 'migration note: typed plan approve is retired'],
  ['skills/review/SKILL.md', 'migration note: typed review accept is retired'],
  ['skills/verify/SKILL.md', 'migration note: typed verify reopen/unblock are retired'],
  ['skills/release/SKILL.md', 'migration note: typed release approve is retired'],
  // Engine files owned by other 1.9.1 agents (policy/autopilot, CLI output); migrate, then remove the entry.
  ['scripts/lib/policy/', 'deny/ask reasons still name /ai-eos:plan|release approve; migrate to /ai-eos:decide approve ...'],
  ['scripts/cmd/plan.mjs', 'CLI output still names /ai-eos:plan approve; migrate to /ai-eos:decide approve plan'],
  ['scripts/cmd/release.mjs', 'CLI output still names /ai-eos:release approve; migrate to /ai-eos:decide approve release'],
  ['scripts/cmd/archive.mjs', 'CLI output still names /ai-eos:analyze; migrate to /ai-eos:go'],
  ['scripts/lib/preconditions.mjs', 'error text still names /ai-eos:plan; migrate to /ai-eos:go'],
  ['scripts/lib/cli.mjs', 'error text still names /ai-eos:analyze; migrate to /ai-eos:setup'],
  ['scripts/lib/config.mjs', 'code comment naming /ai-eos:ship (not user-facing)'],
];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(md|mjs|js|json|sh)$/.test(e.name)) out.push(p);
  }
  return out;
}

const read = (rel) => fs.readFileSync(path.join(plugin, rel), 'utf8');

test('no retired slash command or approval verb is taught outside the allowlist', () => {
  const hits = [];
  for (const root of ROOTS) {
    for (const file of walk(path.join(plugin, root))) {
      const rel = path.relative(plugin, file).split(path.sep).join('/');
      if (ALLOWLIST.some(([prefix]) => rel === prefix || (prefix.endsWith('/') && rel.startsWith(prefix)))) continue;
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (RETIRED.some((re) => re.test(line))) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 140)}`);
      });
    }
  }
  assert.deepEqual(hits, [], `retired commands are still taught (use /ai-eos:go, /ai-eos:decide ...):\n${hits.join('\n')}`);
});

test('every allowlist entry exists', () => {
  for (const [prefix] of ALLOWLIST) assert.ok(fs.existsSync(path.join(plugin, prefix)), `${prefix} missing: drop it from the allowlist`);
});

test('reviewers use no parallel slot: run, ship and dispatch-protocol no longer say to dispatch fewer tasks', () => {
  for (const f of ['skills/run/SKILL.md', 'skills/ship/SKILL.md', 'skills/multi-agent-execution/references/dispatch-protocol.md', 'skills/multi-agent-execution/SKILL.md']) {
    assert.doesNotMatch(read(f), /fewer \(`--max`\)|tasks? fewer|takes? (one|a) (agent )?slot|one slot each/i, f);
  }
});

test('go applies resume whenever actions is non-empty', () => {
  const text = read('skills/go/SKILL.md');
  assert.match(text, /actions\.length > 0/);
  assert.match(text, /tasks_in_progress_unlocked/);
  assert.match(text, /\/ai-eos:decide recommended/);
});
