// Context checkpoints: a compact snapshot written before compaction and re-injected after.
import { atomicWriteJson, listFiles, nowIso, readJson } from './io.mjs';
import fs from 'node:fs';
import { writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { readRunState } from './runstate.mjs';
import { buildStatus, renderStatus } from './status.mjs';

const KEEP = 20;

export function writeCheckpoint(root, { trigger = null, sessionId = null } = {}) {
  const ws = workspace(root);
  const status = buildStatus(root, { sync: false });
  const at = nowIso();
  const run = readRunState(root);
  const snapshot = { at, trigger, session_id: sessionId, status, run };
  const file = `${ws.checkpoints}/${at.replace(/[:.]/g, '-')}.json`;
  atomicWriteJson(file, snapshot);
  const all = listFiles(ws.checkpoints).filter((f) => f.endsWith('.json')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) {
    try { fs.unlinkSync(`${ws.checkpoints}/${old}`); } catch { /* ignore */ }
  }
  const runLine = run?.stage ? `\nRun: ${[run.command ? `/ai-eos:${run.command}` : null, run.args || null].filter(Boolean).join(' ')}, stage ${run.stage}${run.step ? `, step ${run.step}` : ''}` : '';
  writeSection(ws.md('progress.md'), 'checkpoint', `Checkpoint ${at}${trigger ? ` (${trigger} compaction)` : ''}${runLine}\n\n\`\`\`text\n${renderStatus(status)}\n\`\`\``);
  return { file, snapshot };
}

export function latestCheckpoint(root) {
  const ws = workspace(root);
  const all = listFiles(ws.checkpoints).filter((f) => f.endsWith('.json')).sort();
  return all.length ? readJson(`${ws.checkpoints}/${all.at(-1)}`, null) : null;
}
