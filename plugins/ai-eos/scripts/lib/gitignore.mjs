// engineering/.ai-eos/.gitignore: the runtime files that stay out of git (evidence/*.json and reports/ stay committed).
// `aieos init` writes it, `aieos migrate` and `aieos doctor --repair` add the entries a newer plugin version needs to an
// existing one. Existing lines (including the developer's own) are never removed or reordered.
import fs from 'node:fs';
import { atomicWrite } from './io.mjs';

export const IGNORED = ['checkpoints/', '*.lock', '*.tmp', 'locks.json', 'touched.json', 'integration.json', 'prompts.jsonl', 'evidence/logs/', 'events.jsonl', 'events.1.jsonl', 'events.*.jsonl', 'verify-clock.json', 'usage.json', 'worktree.json', 'worktrees.json', 'session.json', 'run.json', 'dispatch-hold.json', 'replan-allowance.json', 'notify.jsonl', 'notify.1.jsonl', 'prompts-paired.json', 'speculative.json', 'speculative/', 'snapshots.json', 'snapshots/', 'settle/', 'state.json.bak', 'state.json.corrupt-*', '*.lock.stale.*', '*.lock.break', 'migrations/'];

export const HEADER = '# Local-only AI-EOS files (evidence/*.json and reports/ stay committed)';

/** The IGNORED entries an existing .gitignore lacks, or null when the file does not exist. */
export function missingIgnoreEntries(file) {
  let current;
  try { current = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  return IGNORED.filter((l) => !have.has(l));
}

/** Append the missing entries to an existing .gitignore. Returns the entries added ([] when complete or absent). */
export function addMissingIgnoreEntries(file) {
  const missing = missingIgnoreEntries(file);
  if (!missing?.length) return [];
  const current = fs.readFileSync(file, 'utf8');
  atomicWrite(file, `${current.replace(/\s*$/, '')}\n${missing.join('\n')}\n`);
  return missing;
}
