// Where the time went: workflow stages, agent tasks (with their routed model), checks and
// permission prompts, computed from records the engine and hooks already keep.
import fs from 'node:fs';
import { listEvidence } from './checks.mjs';
import { readEvents } from './events.mjs';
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

// ---- Concurrency per stage ----------------------------------------------------------------
// Agent busy intervals come from `agent` events (SubagentStart/SubagentStop hooks). Older
// workflows have none: then each task's IN_PROGRESS spell (dispatch → next transition) stands in.

const SERIAL_AVG = 1.5;
const SERIAL_SOLO = 0.5;
const HUMAN_WAIT = new Set(['AWAITING_APPROVAL']);

/**
 * Pair `agent` start/stop events into busy intervals [{ key, agent_type, start, end }] (epoch ms).
 * A start without a stop runs until `now`; a stop without a start is ignored.
 */
export function agentIntervals(events, now) {
  const end = Date.parse(now);
  const open = new Map();
  const out = [];
  const sorted = events.filter((e) => e.type === 'agent').sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || Date.parse(a.ts) - Date.parse(b.ts));
  for (const e of sorted) {
    const at = Date.parse(e.ts);
    if (!Number.isFinite(at)) continue;
    const key = e.agent_id || `type:${e.agent_type || '?'}`;
    if (e.action === 'start') {
      if (!open.has(key)) open.set(key, { key, agent_type: e.agent_type ?? null, start: at });
    } else if (e.action === 'stop') {
      const o = open.get(key);
      if (!o) continue;
      open.delete(key);
      out.push({ ...o, end: Math.max(o.start, at) });
    }
  }
  for (const o of open.values()) out.push({ ...o, end: Math.max(o.start, end) });
  return out;
}

/** Fallback for workflows without `agent` events: each task's IN_PROGRESS spell from state history. */
export function taskIntervals(state, now) {
  const out = [];
  for (const [taskId, t] of Object.entries(state?.tasks || {})) {
    const hist = t?.history || [];
    for (let i = 0; i < hist.length; i++) {
      if (hist[i].to !== 'IN_PROGRESS') continue;
      const start = Date.parse(hist[i].at);
      const stop = hist[i + 1]?.at ?? (t.state === 'IN_PROGRESS' ? now : null);
      const end = stop ? Date.parse(stop) : NaN;
      if (Number.isFinite(start) && Number.isFinite(end)) out.push({ key: `${taskId}#${i}`, task_id: taskId, start, end: Math.max(start, end) });
    }
  }
  return out;
}

/**
 * Per workflow stage: wall_ms, agent_ms (busy intervals clipped to the stage), avg (agent_ms /
 * wall_ms), peak (most agents running at once), solo_ms (stage time with no agent running),
 * agents (intervals that overlapped it) and flag ('serial' or null; human-wait stages never flag).
 */
export function stageConcurrency(history, intervals, now, source = null) {
  const stages = {};
  const h = history || [];
  for (let i = 0; i < h.length; i++) {
    const s = Date.parse(h[i].at);
    const e = Date.parse(h[i + 1]?.at ?? now);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) continue;
    const st = (stages[h[i].to] ||= { wall_ms: 0, agent_ms: 0, peak: 0, solo_ms: 0, seen: new Set() });
    st.wall_ms += e - s;
    const deltas = [];
    intervals.forEach((iv, idx) => {
      const a = Math.max(iv.start, s);
      const b = Math.min(iv.end, e);
      if (b <= a) return;
      st.seen.add(idx);
      st.agent_ms += b - a;
      deltas.push([a, 1], [b, -1]);
    });
    // Ends before starts at the same instant: back-to-back agents are not concurrent.
    deltas.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let cur = 0;
    let t = s;
    for (const [at, d] of deltas) {
      if (cur === 0) st.solo_ms += at - t;
      cur += d;
      t = at;
      st.peak = Math.max(st.peak, cur);
    }
    st.solo_ms += e - t; // cur is 0 again after the last end
  }
  const out = {};
  for (const [name, st] of Object.entries(stages)) {
    const agents = st.seen.size;
    const avg = st.wall_ms > 0 ? Math.round((st.agent_ms / st.wall_ms) * 100) / 100 : 0;
    const serial = agents > 0 && !HUMAN_WAIT.has(name) && st.wall_ms > 0 && (st.agent_ms / st.wall_ms < SERIAL_AVG || st.solo_ms / st.wall_ms > SERIAL_SOLO);
    out[name] = { wall_ms: st.wall_ms, agent_ms: st.agent_ms, avg, peak: st.peak, solo_ms: st.solo_ms, agents, flag: serial ? 'serial' : null, source };
  }
  return out;
}

/** Concurrency per stage for a workflow, from `agent` events or (older workflows) task timestamps. */
export function buildConcurrency(root, state, now) {
  let events = [];
  try { events = readEvents(root, { types: ['agent'] }); } catch { /* no log */ }
  let intervals = agentIntervals(events, now);
  let source = 'agent_events';
  if (!events.length) {
    intervals = taskIntervals(state, now);
    source = intervals.length ? 'task_timestamps' : null;
  }
  return stageConcurrency(state?.history, intervals, now, source);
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
    stages, concurrency: buildConcurrency(root, state, now), tasks, checks: Object.values(checks).sort((a, b) => b.total_ms - a.total_ms),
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
  const conc = Object.entries(t.concurrency || {}).filter(([, c]) => c.agents > 0).sort((a, b) => b[1].wall_ms - a[1].wall_ms);
  if (conc.length) {
    const fromTasks = conc.some(([, c]) => c.source === 'task_timestamps');
    lines.push('', `Concurrency per stage (agent = busy time summed over agents; solo = orchestrator only, no agent running${fromTasks ? '; from task dispatch/report timestamps, no agent events recorded' : ''}):`);
    for (const [s, c] of conc) {
      const pct = c.wall_ms ? Math.round((c.solo_ms / c.wall_ms) * 100) : 0;
      const note = c.flag === 'serial' ? '  serial' : HUMAN_WAIT.has(s) ? '  (human wait)' : '';
      lines.push(`  ${s.padEnd(18)} wall ${fmt(c.wall_ms).padStart(7)}  agent ${fmt(c.agent_ms).padStart(7)}  avg ${c.avg.toFixed(2).padStart(5)}  peak ${String(c.peak).padStart(2)}  solo ${fmt(c.solo_ms).padStart(7)} (${pct}%)  ${String(c.agents).padStart(2)} agent(s)${note}`);
    }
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
