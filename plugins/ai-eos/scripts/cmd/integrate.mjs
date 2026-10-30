import { spawnSync } from 'node:child_process';
import { UsageError } from '../lib/errors.mjs';
import { matchAny } from '../lib/glob.mjs';
import { table, writeSection } from '../lib/markers.mjs';
import { workspace } from '../lib/paths.mjs';
import { loadPlan, PLUGIN_PREFIX } from '../lib/plan.mjs';
import { loadTouched } from '../lib/touched.mjs';
import { loadReport } from '../lib/trace.mjs';

function gitChangedFiles(root) {
  const r = spawnSync('git', ['status', '--porcelain=v1', '-uall', '-z', '--', '.', ':(exclude)engineering'], {
    cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean).map((e) => e.slice(3).replace(/\\/g, '/')).filter((p) => p && !p.endsWith('/'));
}

export async function run({ root, args, out }) {
  const [sub = 'check'] = args;
  if (sub !== 'check') throw new UsageError('Usage: aieos integrate check');
  const { plan } = loadPlan(root);
  const tasks = plan?.tasks || [];
  const touched = loadTouched(root).entries.filter((e) => !e.path.startsWith('engineering/'));
  const violations = [];
  const conflicts = [];
  const orchestratorEdits = new Set();
  const byFile = new Map();

  for (const e of touched) {
    if (!byFile.has(e.path)) byFile.set(e.path, new Set());
    byFile.get(e.path).add(e.task_id || e.agent_type);
    if (e.agent_type === 'main') {
      orchestratorEdits.add(e.path);
      continue;
    }
    if (!e.agent_type.startsWith(PLUGIN_PREFIX)) {
      violations.push(`${e.path} modified by non-AI-EOS agent ${e.agent_type}`);
      continue;
    }
    const task = tasks.find((t) => t.task_id === e.task_id);
    if (task && !matchAny(e.path, task.files_owned, { anchored: true })) {
      violations.push(`${e.path} modified by ${e.task_id} outside its ownership`);
    }
  }
  for (const [file, owners] of byFile) {
    const agents = [...owners].filter((o) => o !== 'main');
    if (agents.length > 1) conflicts.push(`${file} modified by ${agents.join(', ')}`);
  }

  const reported = new Set();
  for (const t of tasks) {
    const r = loadReport(root, t.task_id);
    for (const f of [...(r?.files_created || []), ...(r?.files_modified || [])]) reported.add(f);
  }
  const changed = gitChangedFiles(root);
  const unreported = changed ? changed.filter((f) => !reported.has(f) && !orchestratorEdits.has(f)) : [];
  const phantom = changed ? [...reported].filter((f) => !changed.includes(f) && !f.startsWith('engineering/')) : [];

  const ok = violations.length === 0 && conflicts.length === 0;
  const rows = [
    ...violations.map((v) => ['ownership violation', v]),
    ...conflicts.map((c) => ['concurrent edit', c]),
    ...[...orchestratorEdits].map((f) => ['orchestrator edit (review)', f]),
    ...unreported.map((f) => ['changed but not in any report', f]),
    ...phantom.map((f) => ['reported but unchanged (or committed)', f]),
  ];
  writeSection(
    workspace(root).md('review-report.md'),
    'integration',
    `Checked ${new Date().toISOString()}: **${ok ? 'no ownership violations or conflicts' : 'ISSUES FOUND'}**\n\n${rows.length ? table(['Kind', 'Detail'], rows) : '_Nothing to report._'}${changed === null ? '\n\n_Not a git repository: diff-based checks skipped._' : ''}`,
  );
  const data = { ok, violations, conflicts, orchestrator_edits: [...orchestratorEdits], unreported, phantom };
  out.print(
    [`Integration check: ${ok ? 'OK' : 'ISSUES FOUND'}`, ...rows.map(([k, d]) => `  ${k}: ${d}`)].join('\n'),
    data,
  );
  return ok ? 0 : 1;
}
