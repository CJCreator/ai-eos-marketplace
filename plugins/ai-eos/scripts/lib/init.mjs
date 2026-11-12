// `aieos init`: create the engineering workspace without ever overwriting existing files.
import fs from 'node:fs';
import path from 'node:path';
import { addMissingIgnoreEntries, HEADER, IGNORED } from './gitignore.mjs';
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
  if (!exists(ignore)) {
    atomicWrite(ignore, `${HEADER}\n${IGNORED.join('\n')}\n`);
    track(ignore, true);
  } else {
    track(ignore, addMissingIgnoreEntries(ignore).length > 0);
  }

  return { root: ws.root, created, kept };
}
