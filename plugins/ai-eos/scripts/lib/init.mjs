// `aieos init`: create the engineering workspace without ever overwriting existing files.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, atomicWriteJson, ensureDir, exists } from './io.mjs';
import { pluginRoot, workspace } from './paths.mjs';
import { newState } from './state.mjs';

export const ENGINEERING_FILES = [
  'requirements.md', 'repo-analysis.md', 'architecture.md', 'plan.md', 'progress.md', 'checks.md',
  'review-report.md', 'recovery-log.md', 'decisions.md', 'risks.md', 'release-notes.md',
];

const EMPTY_JSON = {
  approvals: { approvals: [], last_attempt: null },
  locks: { locks: [] },
  recovery: { items: [] },
  findings: { findings: [] },
  touched: { entries: [] },
};

export function initWorkspace(root) {
  const ws = workspace(root);
  const created = [];
  const kept = [];
  const track = (p, wasCreated) => (wasCreated ? created : kept).push(path.relative(ws.root, p).replace(/\\/g, '/'));

  for (const dir of [ws.eng, ws.dot, ws.reports, ws.evidence, ws.logs, ws.checkpoints]) ensureDir(dir);

  const templates = path.join(pluginRoot(), 'templates');
  for (const name of ENGINEERING_FILES) {
    const target = ws.md(name);
    if (exists(target)) {
      track(target, false);
      continue;
    }
    atomicWrite(target, fs.readFileSync(path.join(templates, 'engineering', name), 'utf8'));
    track(target, true);
  }

  if (exists(ws.config)) {
    track(ws.config, false);
  } else {
    atomicWrite(ws.config, fs.readFileSync(path.join(templates, 'ai-eos.config.json'), 'utf8'));
    track(ws.config, true);
  }

  if (exists(ws.state)) {
    track(ws.state, false);
  } else {
    atomicWriteJson(ws.state, newState());
    track(ws.state, true);
  }

  for (const [key, value] of Object.entries(EMPTY_JSON)) {
    const target = ws[key];
    if (exists(target)) {
      track(target, false);
    } else {
      atomicWriteJson(target, value);
      track(target, true);
    }
  }

  // Runtime churn stays out of git; evidence JSON and agent reports are committed for traceability.
  const ignore = `${ws.dot}/.gitignore`;
  const IGNORED = ['checkpoints/', '*.lock', '*.tmp', 'locks.json', 'touched.json', 'integration.json', 'prompts.jsonl', 'evidence/logs/', 'events.jsonl', 'events.1.jsonl', 'events.*.jsonl', 'verify-clock.json', 'usage.json', 'worktree.json', 'worktrees.json', 'session.json', 'notify.jsonl', 'notify.1.jsonl', 'prompts-paired.json', 'speculative.json', 'speculative/', 'snapshots.json', 'snapshots/', 'state.json.bak', 'state.json.corrupt-*', '*.lock.stale.*', 'migrations/'];
  if (!exists(ignore)) {
    atomicWrite(ignore, `# Local-only AI-EOS files (evidence/*.json and reports/ stay committed)\n${IGNORED.join('\n')}\n`);
    track(ignore, true);
  } else {
    const current = fs.readFileSync(ignore, 'utf8');
    const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
    const missing = IGNORED.filter((l) => !have.has(l));
    if (missing.length) {
      atomicWrite(ignore, `${current.replace(/\s*$/, '')}\n${missing.join('\n')}\n`);
      track(ignore, true);
    } else track(ignore, false);
  }

  return { root: ws.root, created, kept };
}
