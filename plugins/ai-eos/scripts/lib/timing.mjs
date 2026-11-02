// Where the time went: workflow stages, agent tasks (with their routed model), checks and
// permission prompts, computed from records the engine and hooks already keep.
import fs from 'node:fs';
import { listEvidence } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { readJson } from './io.mjs';
import { resolveModel } from './models.mjs';
import { loadPlan } from './plan.mjs';
import { workspace } from './paths.mjs';
import { loadState } from './state.mjs';

const ms = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) : null);
export const fmt = (v) => {
  if (v === null || v === undefined) return '—';
  const s = Math.round(v / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};

export const NO_USAGE = 'No usage recorded (the live view writes it while Claude Code runs)';

/** Tokens and cost accumulated by the live view (engineering/.ai-eos/usage.json), or null. */
export function loadUsage(root) {
  const usage = readJson(`${workspace(root).dot}/usage.json`, null);
  return usage && typeof usage === 'object' ? usage : null;
}

export const fmtTokens = (n) => {
  if (!Number.isFinite(n)) return '—';
  return n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`;
};
export const fmtCost = (v) => (Number.isFinite(v) ? `$${v.toFixed(2)}` : '—');

function usageRow(u) {
  if (!u) return null;
  const n = (k) => Number(u[k]) || 0;
  return { input_tokens: n('input_tokens'), output_tokens: n('output_tokens'), cache_read_input_tokens: n('cache_read_input_tokens'), cache_creation_input_tokens: n('cache_creation_input_tokens'), cost_usd: Number.isFinite(Number(u.cost_usd)) ? Number(u.cost_usd) : null, turns: n('turns') };
}

export function promptLog(root) {
  const file = `${workspace(root).dot}/prompts.jsonl`;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}

export function buildTiming(root, now = new Date().toISOString(), { tokens = false } = {}) {
  const state = loadState(root);
  const usage = tokens ? loadUsage(root) : null;
  const { config } = loadConfig(root);
  const { plan } = loadPlan(root);

  // Time spent in each workflow state (the current one runs until now).
  const stages = {};
  const h = state.history || [];
  for (let i = 0; i < h.length; i++) {
    const d = ms(h[i].at, h[i + 1]?.at ?? now);
    stages[h[i].to] = (stages[h[i].to] || 0) + (d || 0);
  }

  const tasks = (plan?.tasks || []).map((t) => {
    const hist = state.tasks?.[t.task_id]?.history || [];
    const first = (to) => hist.find((x) => x.to === to)?.at ?? null;
    const last = (to) => [...hist].reverse().find((x) => x.to === to)?.at ?? null;
    const started = first('IN_PROGRESS');
    const reported = last('REPORTED');
    const verified = last('VERIFIED');
    return {
      task_id: t.task_id, agent: t.agent, complexity: t.complexity,
      model: resolveModel(config, { agent: t.agent, task: t }).model,
      dispatches: hist.filter((x) => x.to === 'IN_PROGRESS').length,
      state: state.tasks?.[t.task_id]?.state || 'PENDING',
      agent_ms: ms(started, reported), verify_wait_ms: ms(reported, verified), total_ms: ms(started, verified),
      ...(tokens ? { usage: usageRow(usage?.by_task?.[t.task_id]) } : {}),
    };
  });

  const checks = {};
  for (const e of listEvidence(root)) {
    if (e.recorded_by !== 'aieos check run') continue;
    const c = (checks[e.check_id] ||= { check_id: e.check_id, runs: 0, total_ms: 0, max_ms: 0, fails: 0 });
    c.runs++;
    c.total_ms += e.duration_ms || 0;
    c.max_ms = Math.max(c.max_ms, e.duration_ms || 0);
    if (e.verdict !== 'PASS') c.fails++;
  }

  const prompts = promptLog(root);
  const byActor = {};
  for (const p of prompts) byActor[p.agent_type || 'main session'] = (byActor[p.agent_type || 'main session'] || 0) + 1;

  const reports = fs.existsSync(workspace(root).reports) ? fs.readdirSync(workspace(root).reports).filter((f) => f.endsWith('.json')) : [];
  const adhoc = reports.map((f) => readJson(`${workspace(root).reports}/${f}`, null)).filter(Boolean)
    .filter((r) => !(plan?.tasks || []).some((t) => t.task_id === r.task_id))
    .map((r) => ({ task_id: r.task_id, agent: r.agent, model: resolveModel(config, { agent: r.agent }).model, at: r._captured?.at ?? null }));

  return {
    workflow: { state: state.state, since: h[0]?.at ?? null, elapsed_ms: ms(h[0]?.at, now) },
    stages, tasks, checks: Object.values(checks).sort((a, b) => b.total_ms - a.total_ms),
    prompts: { count: prompts.length, by_actor: byActor, last: prompts.slice(-5) },
    adhoc_agents: adhoc,
    ...(tokens ? { usage: usage ? { workflow: usageRow(usage.workflow), by_phase: usage.by_phase || {}, by_agent: usage.by_agent || {}, updated_at: usage.updated_at ?? null } : null } : {}),
  };
}

const tokensCell = (u) => (u ? `${fmtTokens(u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)} in / ${fmtTokens(u.output_tokens)} out ${fmtCost(u.cost_usd)}` : '—');

export function renderTiming(t) {
  const lines = [`Workflow ${t.workflow.state}, ${fmt(t.workflow.elapsed_ms)} since the workspace was created.`, '', 'Time per stage:'];
  for (const [s, v] of Object.entries(t.stages).sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${s.padEnd(18)} ${fmt(v).padStart(7)}${s === 'AWAITING_APPROVAL' ? '  (waiting for your plan approval)' : ''}`);
  }
  if (t.tasks.length) {
    lines.push('', 'Tasks (agent = dispatch → report; verify = report → VERIFIED):');
    for (const k of t.tasks) {
      const tok = 'usage' in k ? `  tokens ${tokensCell(k.usage)}` : '';
      lines.push(`  ${k.task_id.padEnd(9)} ${k.agent.padEnd(18)} ${k.complexity.padEnd(3)} ${k.model.padEnd(7)} agent ${fmt(k.agent_ms).padStart(7)}  verify ${fmt(k.verify_wait_ms).padStart(7)}  ${k.dispatches > 1 ? `${k.dispatches} dispatches  ` : ''}${k.state}${tok}`);
    }
  }
  if ('usage' in t) {
    if (!t.usage) lines.push('', NO_USAGE);
    else {
      const w = t.usage.workflow;
      lines.push('', `Workflow total: ${tokensCell(w)}${w ? ` (${w.turns} turn(s); cache read ${fmtTokens(w.cache_read_input_tokens)}, cache write ${fmtTokens(w.cache_creation_input_tokens)})` : ''}${t.usage.updated_at ? ` as of ${t.usage.updated_at}` : ''}`);
    }
  }
  if (t.checks.length) {
    lines.push('', 'Checks (executed runs; reused PASSes cost nothing and are not counted):');
    for (const c of t.checks) lines.push(`  ${c.check_id.padEnd(20)} ${String(c.runs).padStart(3)} run(s)  total ${fmt(c.total_ms).padStart(7)}  slowest ${fmt(c.max_ms).padStart(7)}${c.fails ? `  ${c.fails} not PASS` : ''}`);
  }
  if (t.adhoc_agents.length) lines.push('', `Analysis/review agents: ${t.adhoc_agents.map((a) => `${a.task_id} (${a.agent}, ${a.model})`).join(', ')}`);
  lines.push('', t.prompts.count
    ? `Permission prompts: ${t.prompts.count} (${Object.entries(t.prompts.by_actor).map(([a, n]) => `${a}: ${n}`).join(', ')}). Recent: ${t.prompts.last.map((p) => `"${String(p.message || '').slice(0, 60)}"`).join('; ')}`
    : 'Permission prompts: none recorded.');
  return lines.join('\n');
}
