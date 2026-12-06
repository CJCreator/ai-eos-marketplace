// Where the time went: workflow stages, agent tasks (with their routed model), checks and
// permission prompts, computed from records the engine and hooks already keep.
import fs from 'node:fs';
import { listEvidence } from './checks.mjs';
import { readEvents } from './events.mjs';
import { loadInbox } from './inbox.mjs';
import { speculativeTiming } from './speculative.mjs';
import { loadConfig } from './config.mjs';
import { readJson } from './io.mjs';
import { resolveModel } from './models.mjs';
import { loadPlan } from './plan.mjs';
import { workspace } from './paths.mjs';
import { loadState } from './state.mjs';
import { tailTiming, verifyBudgetMinutes } from './verifyclock.mjs';

const ms = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) : null);
export const fmt = (v) => {
  if (v === null || v === undefined) return '—';
  const s = Math.round(v / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};

const NO_USAGE = 'No usage recorded (the live view writes it while Claude Code runs)';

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

function promptLog(root) {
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
function buildConcurrency(root, state, now) {
  let events = [];
  try { events = readEvents(root, { types: ['agent'], all: true }); } catch { /* no log */ }
  let intervals = agentIntervals(events, now);
  let source = 'agent_events';
  if (!events.length) {
    intervals = taskIntervals(state, now);
    source = intervals.length ? 'task_timestamps' : null;
  }
  return stageConcurrency(state?.history, intervals, now, source);
}

/**
 * Queue and model use from the dispatch, held_by_model, blocked_by_overlap, spilled and settle events:
 *   queue    { tasks, total_wait_ms, max_wait_ms, by_cause: { model_cap|ownership: { tasks, total_wait_ms } } }
 *            (a task's wait = its first dispatch minus the first time it was ready but held back)
 *   spilled  { count, by_route: { 'sonnet→haiku': n } }
 *   by_model { family: { tasks, agent_ms } }  (the family each task actually ran on, from its last dispatch event)
 *   settle   { batches, settled, needs_attention }
 * `tasks` are the rows of buildTiming (task_id, model, agent_ms). Reads the rotated logs too.
 */
export function capacityTiming(root, tasks = []) {
  let events = [];
  try { events = readEvents(root, { types: ['dispatch', 'held_by_model', 'blocked_by_overlap', 'spilled', 'settle'], all: true }); } catch { /* no log */ }
  const firstHeld = new Map();
  const firstDispatch = new Map();
  const lastDispatch = new Map();
  const byRoute = {};
  const settle = { batches: 0, settled: 0, needs_attention: 0 };
  for (const e of events) {
    const at = Date.parse(e.ts);
    if (e.type === 'held_by_model' || e.type === 'blocked_by_overlap') {
      for (const t of Array.isArray(e.tasks) ? e.tasks : []) {
        if (t?.task_id && !firstHeld.has(t.task_id) && Number.isFinite(at)) firstHeld.set(t.task_id, { at, cause: e.type === 'held_by_model' ? 'model_cap' : 'ownership' });
      }
    } else if (e.type === 'dispatch' && e.task_id) {
      if (!firstDispatch.has(e.task_id) && Number.isFinite(at)) firstDispatch.set(e.task_id, at);
      lastDispatch.set(e.task_id, e.model);
    } else if (e.type === 'spilled') {
      for (const t of Array.isArray(e.tasks) ? e.tasks : []) {
        const key = `${t.from}→${t.to}`;
        byRoute[key] = (byRoute[key] || 0) + 1;
      }
    } else if (e.type === 'settle') {
      settle.batches++;
      settle.settled += Array.isArray(e.settled) ? e.settled.length : 0;
      settle.needs_attention += Array.isArray(e.needs_attention) ? e.needs_attention.length : 0;
    }
  }
  const queue = { tasks: 0, total_wait_ms: 0, max_wait_ms: 0, by_cause: {} };
  for (const [id, held] of firstHeld) {
    const dispatched = firstDispatch.get(id);
    if (dispatched === undefined || dispatched < held.at) continue;
    const wait = dispatched - held.at;
    queue.tasks++;
    queue.total_wait_ms += wait;
    queue.max_wait_ms = Math.max(queue.max_wait_ms, wait);
    const c = (queue.by_cause[held.cause] ||= { tasks: 0, total_wait_ms: 0 });
    c.tasks++;
    c.total_wait_ms += wait;
  }
  const byModel = {};
  for (const k of tasks) {
    if (!Number.isFinite(k.agent_ms)) continue;
    const family = lastDispatch.get(k.task_id) || k.model;
    const m = (byModel[family] ||= { tasks: 0, agent_ms: 0 });
    m.tasks++;
    m.agent_ms += k.agent_ms;
  }
  return { queue, spilled: { count: Object.values(byRoute).reduce((n, v) => n + v, 0), by_route: byRoute }, by_model: byModel, settle };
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
    stages, concurrency: buildConcurrency(root, state, now), speculative: speculativeTiming(root), capacity: capacityTiming(root, tasks), tail: tailTiming(state, verifyBudgetMinutes(config), now), tasks, checks: Object.values(checks).sort((a, b) => b.total_ms - a.total_ms),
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
  if (t.tail) {
    const b = t.tail.budget_minutes;
    lines.push('', `Review and verify tail (first INTEGRATING/VERIFYING to ${t.tail.running ? 'now' : 'COMPLETED'}): ${fmt(t.tail.elapsed_ms)}${b ? ` against a ${b} min budget${t.tail.within_budget ? ' (within budget)' : ' (OVER budget)'}` : ' (no budget set)'}`);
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
  const cap = t.capacity;
  if (cap) {
    const models = Object.entries(cap.by_model || {}).sort((a, b) => b[1].agent_ms - a[1].agent_ms);
    if (models.length) {
      lines.push('', 'Model use (the model each task ran on; agent = dispatch → report):');
      for (const [m, v] of models) lines.push(`  ${m.padEnd(8)} ${String(v.tasks).padStart(3)} task(s)  agent ${fmt(v.agent_ms).padStart(7)}`);
    }
    if (cap.spilled?.count) lines.push(`Spill-down: ${cap.spilled.count} task(s) ran on a cheaper model because their own was at its cap (${Object.entries(cap.spilled.by_route).map(([r, n]) => `${r}: ${n}`).join(', ')}).`);
    if (cap.queue?.tasks) {
      const causes = Object.entries(cap.queue.by_cause).map(([c, v]) => `${c === 'model_cap' ? 'model cap' : 'file ownership'}: ${v.tasks} task(s), ${fmt(v.total_wait_ms)}`).join('; ');
      lines.push(`Queue: ${cap.queue.tasks} ready task(s) waited ${fmt(cap.queue.total_wait_ms)} in total, longest ${fmt(cap.queue.max_wait_ms)} (${causes}).`);
    }
    if (cap.settle?.batches) lines.push(`Batch verification: ${cap.settle.batches} settle run(s) settled ${cap.settle.settled} task(s); ${cap.settle.needs_attention} needed attention.`);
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
  const sp = t.speculative;
  if (sp && sp.starts) {
    lines.push('', `Speculative starts: ${sp.starts} (${sp.confirmed} confirmed, ${sp.cancelled} cancelled${sp.running ? `, ${sp.running} running` : ''}); saved ${fmt(sp.saved_ms)}, lost ${fmt(sp.lost_ms)}, net ${sp.net_ms < 0 ? '-' : ''}${fmt(Math.abs(sp.net_ms))}`);
  }
  lines.push('', t.prompts.count
    ? `Permission prompts: ${t.prompts.count} (${Object.entries(t.prompts.by_actor).map(([a, n]) => `${a}: ${n}`).join(', ')}). Recent: ${t.prompts.last.map((p) => `"${String(p.message || '').slice(0, 60)}"`).join('; ')}`
    : 'Permission prompts: none recorded.');
  return lines.join('\n');
}

// ---- Prompts that still happen (`aieos report prompts`) -----------------------------------
// prompts.jsonl holds one entry per permission prompt (Notification hook) and, from 1.8.0, the
// guard's own asks with `tool`, `command` and `tag`. Older entries name only the tool in their
// message; their command is taken from the next PostToolUse `tool` event of the same actor.
// Suggested allow rules cover read-only inspection commands only: never a write, delete, push,
// deploy, install or anything a guard asked about (a guard ask is not lifted by an allow rule).

/** Read-only tools a bare allow rule may cover (Read of secrets stays denied by the template's deny rules). */
const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

/** Commands whose second word is an argument, not a subcommand: grouped by their first word. */
const SINGLE_WORD_HEADS = new Set(['cat', 'head', 'tail', 'ls', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'echo', 'tree', 'which', 'pwd', 'stat', 'file', 'du', 'df', 'diff', 'sort', 'uniq', 'jq', 'realpath', 'dirname', 'basename', 'whoami', 'date', 'env', 'printenv', 'type', 'cut', 'column', 'less', 'more', 'find', 'sed', 'awk', 'rm', 'mv', 'cp', 'mkdir', 'touch', 'chmod', 'chown', 'ln', 'curl', 'wget']);

/**
 * Read-only command heads and the allow rule each one gets (same rule style as
 * templates/claude-settings.project.json). Only inspection: nothing here can write, delete,
 * push, deploy or install. `find` (-delete/-exec), `sed` (-i), `git branch` (-D) and every
 * test/build runner (they execute project code) are deliberately absent.
 */
const READ_ONLY_HEADS = {
  'git status': 'git status*', 'git diff': 'git diff*', 'git log': 'git log*', 'git show': 'git show*',
  'git rev-parse': 'git rev-parse*', 'git ls-files': 'git ls-files*', 'git blame': 'git blame*',
  'git remote': 'git remote -v', 'git describe': 'git describe*', 'git shortlog': 'git shortlog*',
  ls: 'ls*', pwd: 'pwd', cat: 'cat *', head: 'head *', tail: 'tail *', wc: 'wc *', tree: 'tree*', which: 'which *',
  echo: 'echo *', diff: 'diff *', sort: 'sort *', jq: 'jq *', grep: 'grep *', rg: 'rg *', stat: 'stat *', file: 'file *',
  du: 'du *', df: 'df*', realpath: 'realpath *', whoami: 'whoami', date: 'date*',
  'npm ls': 'npm ls*', 'npm view': 'npm view *', 'npm outdated': 'npm outdated*', 'pnpm ls': 'pnpm ls*', 'yarn list': 'yarn list*',
  'pip list': 'pip list*', 'pip show': 'pip show*', 'pip freeze': 'pip freeze*',
  'node --version': 'node --version', 'npm --version': 'npm --version', 'python --version': 'python --version', 'python3 --version': 'python3 --version',
  'go version': 'go version', 'go env': 'go env*', 'go list': 'go list*', 'cargo tree': 'cargo tree*', 'dotnet --info': 'dotnet --info',
  'gh pr': null, 'gh issue': null, // subcommand-level below
  'gh pr view': 'gh pr view*', 'gh pr list': 'gh pr list*', 'gh pr diff': 'gh pr diff*', 'gh pr checks': 'gh pr checks*',
  'gh issue view': 'gh issue view*', 'gh issue list': 'gh issue list*', 'gh run view': 'gh run view*', 'gh run list': 'gh run list*',
  'docker ps': 'docker ps*', 'docker images': 'docker images*', 'docker logs': 'docker logs *',
  'kubectl get': 'kubectl get *', 'kubectl describe': 'kubectl describe *', 'kubectl logs': 'kubectl logs *',
};

/** Arguments that turn an otherwise read-only command into a write (any sample with one: no suggestion). */
const WRITE_ARGS = /(^|\s)(-i|--in-place|-delete|-exec|-execdir|--output|-o|--write|--fix)(\s|=|$)|(^|[^<>&0-9])>{1,2}(?!&)|\btee\b/;

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** Tool from "Claude needs your permission to use Bash" style messages, else null. */
function promptTool(message) {
  const m = /permission to use ([A-Za-z0-9_:.-]+)/.exec(String(message || ''));
  return m ? m[1] : null;
}

/** First command of a shell line, with env assignments and a leading `cd … &&` removed. */
function firstCommand(command) {
  let c = String(command || '').trim();
  for (;;) {
    const cd = /^cd\s+\S+\s*(&&|;)\s*/.exec(c);
    if (!cd) break;
    c = c.slice(cd[0].length);
  }
  c = c.split(/\s*(?:&&|\|\||;|\||\n)\s*/)[0] || '';
  const words = c.split(/\s+/).filter(Boolean);
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  return words;
}

/** Normalized head of a command: its first two words, or one when the second is an argument. */
export function commandHead(command) {
  const words = firstCommand(command).map((w) => w.replace(/^["']|["']$/g, ''));
  if (!words.length) return null;
  const first = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  const second = words[1];
  if (SINGLE_WORD_HEADS.has(first) || !second) return first;
  // `--version`-style probes keep their flag; other flags, paths and values end the head.
  if (/^--version$|^--info$/.test(second) || /^[a-z][a-z0-9:_-]*$/i.test(second)) {
    const third = words[2];
    const two = `${first} ${second}`;
    if (READ_ONLY_HEADS[two] === null && third && /^[a-z][a-z0-9_-]*$/i.test(third)) return `${two} ${third}`;
    return two;
  }
  return first;
}

/** The allow rule for one group, or null with the reason none is suggested. */
export function suggestRule(group) {
  if (group.tag) return { rule: null, reason: `asked by the AI-EOS guard (${group.tag}); an allow rule does not lift a guard ask` };
  if (!SHELL_TOOLS.has(group.tool)) {
    if (READ_ONLY_TOOLS.has(group.tool)) return { rule: group.tool, reason: 'read-only tool' };
    return { rule: null, reason: group.tool ? `${group.tool} is not read-only` : 'tool unknown' };
  }
  if (!group.head) return { rule: null, reason: 'command unknown (no matching tool event)' };
  const pattern = READ_ONLY_HEADS[group.head];
  if (!pattern) return { rule: null, reason: 'not a read-only command' };
  if (group.samples.some((s) => WRITE_ARGS.test(s))) return { rule: null, reason: 'a recorded call writes (redirect or write flag)' };
  return { rule: `${group.tool}(${pattern})`, reason: 'read-only command' };
}

/** Allow rules already in the project's Claude Code settings (settings.json and settings.local.json). */
function projectAllowRules(root) {
  const out = new Set();
  for (const f of ['settings.json', 'settings.local.json']) {
    const s = readJson(`${root}/.claude/${f}`, null);
    for (const r of s?.permissions?.allow || []) out.add(r);
  }
  return out;
}

const CORRELATE_MS = 15 * 60 * 1000;

// ---- One ask, one prompt row -----------------------------------------------------------------
// A guard ask is logged twice: once by the guard itself (source 'guard', with tool, command and tag) and
// once by the Notification hook when Claude Code shows the prompt (only the tool is known, from the
// message). From 1.9.0 the Notification hook skips its line when it can pair it with a recent guard ask;
// the report pairs older logs the same way, and the guard line wins.

/** How far apart a guard ask and the Notification line for the same prompt may be. */
export const GUARD_PAIR_MS = 10 * 1000;

/** A guard line that made Claude Code prompt (a park is a denial, not a prompt). */
const isGuardAsk = (p) => Boolean(p) && p.source === 'guard' && p.decision !== 'park';

/** A Notification-hook line (no command of its own; the tool is named in the message). */
const isNotificationLine = (p) => Boolean(p) && p.source !== 'guard' && typeof p.command !== 'string' && typeof p.tool !== 'string';

/**
 * The id of a guard ask: the key the Notification hook claims it under (prompts-paired.json) and the report pairs by.
 * It is derived from the guard line itself, so both sides compute the same id from the same line.
 */
export const guardPairId = (g) => `${g.at}|${g.tool}|${g.command ?? ''}`;

/** The claimed guard ask ids in a workspace's prompts-paired.json (none when it is missing or unreadable). */
export function pairClaims(root) {
  try {
    const data = JSON.parse(fs.readFileSync(`${workspace(root).dot}/prompts-paired.json`, 'utf8'));
    return Array.isArray(data?.paired) ? data.paired.map((p) => p.id).filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Could this Notification line be the prompt of this guard ask? Same tool, at most GUARD_PAIR_MS apart,
 * and the same actor when the Notification names one (a main-session line names none).
 */
export function pairsWithGuard(guard, note, { tool = null } = {}) {
  const noteTool = tool || promptTool(note?.message);
  if (!isGuardAsk(guard) || !noteTool || guard.tool !== noteTool) return false;
  const dt = Math.abs(Date.parse(note.at) - Date.parse(guard.at));
  if (!Number.isFinite(dt) || dt > GUARD_PAIR_MS) return false;
  if (!note.agent_type) return true;
  return (guard.agent_type || 'main') === note.agent_type;
}

/**
 * Drop the Notification lines that duplicate a guard ask. `claims` are the guard-ask ids the Notification hook already
 * paired (prompts-paired.json). A claimed guard ask is paired: its own Notification line was never logged, so it takes
 * no further line, and an unrelated prompt after it (3 s later, same tool) is kept. An unclaimed guard ask keeps the
 * legacy pairing: the nearest unpaired Notification line it pairs with.
 * Returns { prompts, duplicates, paired } (prompts in their original order; `paired` the guard ids this pass paired).
 * Claiming `paired` and de-duplicating again drops nothing more.
 */
export function dedupePrompts(log, claims = []) {
  const claimed = new Set(claims);
  const dropped = new Set();
  const paired = [];
  const notes = log.map((p, i) => ({ p, i })).filter(({ p }) => isNotificationLine(p));
  for (const g of log) {
    if (!isGuardAsk(g)) continue;
    const id = guardPairId(g);
    if (claimed.has(id)) continue;
    const t = Date.parse(g.at);
    let best = null;
    for (const n of notes) {
      if (dropped.has(n.i) || !pairsWithGuard(g, n.p)) continue;
      const d = Math.abs(Date.parse(n.p.at) - t);
      if (!best || d < best.d) best = { i: n.i, d };
    }
    if (best) {
      dropped.add(best.i);
      paired.push(id);
    }
  }
  return { prompts: log.filter((_, i) => !dropped.has(i)), duplicates: dropped.size, paired };
}

/**
 * `aieos report prompts`: prompts grouped by tool + command head + tag, with counts, last seen and
 * a suggested allow rule for the read-only ones. Shape:
 * { count, duplicates, groups: [{ key, tool, head, tag, count, last_seen, actors, samples, rule, reason, already_allowed }], suggested: [rule] }
 * A Notification line that duplicates a guard ask (dedupePrompts) is not counted: `duplicates` says how many.
 */
export function buildPromptsReport(root, { prompts = null, events = null, allowed = null, claims = null } = {}) {
  const { prompts: log, duplicates } = dedupePrompts(prompts ?? promptLog(root), claims ?? pairClaims(root));
  let tools = events;
  if (tools === null) {
    try { tools = readEvents(root, { types: ['tool'] }); } catch { tools = []; }
  }
  tools = tools.filter((e) => e.type === 'tool' || e.type === undefined).map((e) => ({ ...e, t: Date.parse(e.ts) })).filter((e) => Number.isFinite(e.t)).sort((a, b) => a.t - b.t);
  const have = allowed ?? projectAllowRules(root);
  const used = new Set();
  const groups = new Map();
  for (const p of log) {
    const tool = p.tool || promptTool(p.message) || null;
    let command = typeof p.command === 'string' ? p.command : null;
    if (command === null && tool) {
      // The call the prompt was about: the next tool event of the same tool and actor.
      const at = Date.parse(p.at);
      const actor = p.agent_type || 'main';
      const hit = Number.isFinite(at) && tools.find((e, i) => !used.has(i) && e.t >= at - 1000 && e.t - at <= CORRELATE_MS && e.tool === tool && (e.agent_type || 'main') === actor && (used.add(i) || true));
      if (hit) command = SHELL_TOOLS.has(tool) ? String(hit.summary || '') : null;
    }
    const head = command && SHELL_TOOLS.has(tool) ? commandHead(command) : null;
    const tag = p.tag || null;
    const key = `${tool || '?'}|${head || ''}|${tag || ''}`;
    const g = groups.get(key) || { key, tool, head, tag, count: 0, last_seen: null, actors: {}, samples: [] };
    g.count++;
    if (p.at && (!g.last_seen || p.at > g.last_seen)) g.last_seen = p.at;
    const actor = p.agent_type || 'main session';
    g.actors[actor] = (g.actors[actor] || 0) + 1;
    if (command && g.samples.length < 3 && !g.samples.includes(command)) g.samples.push(command.slice(0, 160));
    groups.set(key, g);
  }
  const rows = [...groups.values()].map((g) => {
    const { rule, reason } = suggestRule(g);
    return { ...g, rule, reason, already_allowed: rule !== null && have.has(rule) };
  }).sort((a, b) => b.count - a.count || String(b.last_seen).localeCompare(String(a.last_seen)));
  const suggested = [...new Set(rows.filter((r) => r.rule && !r.already_allowed).map((r) => r.rule))];
  return { count: log.length, duplicates, groups: rows, suggested };
}

export function renderPromptsReport(r) {
  if (!r.count) return 'Permission prompts: none recorded.';
  const dup = r.duplicates ? ` (${r.duplicates} duplicate Notification line(s) of guard asks not counted)` : '';
  const lines = [`Permission prompts: ${r.count}, in ${r.groups.length} group(s) (tool · command · guard tag)${dup}:`];
  for (const g of r.groups) {
    const what = [g.tool || '?', g.head, g.tag ? `[${g.tag}]` : null].filter(Boolean).join(' · ');
    const note = g.rule ? (g.already_allowed ? `allowed already: ${g.rule}` : `suggest allow ${g.rule}`) : g.reason;
    lines.push(`  ${String(g.count).padStart(4)}×  ${what.padEnd(36)} last ${g.last_seen || '—'}  ${note}`);
  }
  lines.push('', r.suggested.length
    ? `Suggested allow rules (read-only only): ${r.suggested.join(', ')}\nTo add them to .claude/settings.json: aieos config install-settings --auto --apply-suggested`
    : 'No allow rules to suggest: the prompts left are not for read-only commands.');
  return lines.join('\n');
}

// ---- Where the time went waiting (`aieos report timing --waits`, 2.1.0) ----------------------
// The workflow's wall time, split into buckets. Each moment falls in exactly one bucket, checked in this order:
//   dead_agent            from an agent's last sign of life (tool event) until its lock was removed as stale or orphaned, or
//                         handed out again by a `relaunch` dispatch
//   agents                a lock is held by a running agent (a `zombie` lock counts until the agent stopped or reported)
//   waiting_for_developer AWAITING_APPROVAL or BLOCKED, a parked verify clock, or an inbox item that blocks work, from
//                         inbox_open to inbox_answer
//   orchestrator          no lock and no wait, and the gap to the next event is shorter than IDLE_GAP_MS
//   idle                  the same gap is IDLE_GAP_MS or longer, or it follows a `stall` event (Stop hook)
// The window runs from the first history entry to COMPLETED (or to now).

const WAIT_BUCKETS = ['agents', 'orchestrator', 'waiting_for_developer', 'idle', 'dead_agent'];
const IDLE_GAP_MS = 5 * 60 * 1000;
const WAITING_RUN_BUCKETS = new Set(['waiting_for_developer', 'idle', 'dead_agent']);
const WAIT_STATES = new Set(['AWAITING_APPROVAL', 'BLOCKED']);
const BLOCKING_KINDS = new Set(['plan', 'unblock', 'budget', 'recovery']);
const LONGEST = 5;

const safely = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
const round1 = (v) => Math.round(v * 10) / 10;
const minutesOf = (ms) => round1(ms / 60000);

/** Epoch ms of the last sign of life of an agent before `ms`: a tool event of its agent_id or task, else the lock start. */
function lastActivity(events, o, ms) {
  let last = o.start;
  for (const e of events) {
    if (e._ms > ms) break;
    if (e._ms <= last) continue;
    const mine = (e.type === 'tool' || e.type === 'agent') && ((o.agent_id && e.agent_id === o.agent_id) || (e.type === 'tool' && e.task_id && e.task_id === o.task_id));
    if (mine) last = e._ms;
  }
  return last;
}

/**
 * Busy lock intervals from the lock events: { bucket: 'agents'|'dead_agent', task_id, start, end } (epoch ms).
 * A lock removed as `stale` or `orphaned` (or handed out again by a `relaunch` dispatch) means its agent was gone:
 * the time from the agent's last sign of life to that moment is dead_agent time. A `zombie` lock (its task already
 * ended) counts only until the agent stopped or the task reported.
 */
function lockIntervals(events, endMs) {
  const out = [];
  const open = new Map();
  const push = (bucket, o, start, end) => out.push({ bucket, task_id: o.task_id, start, end: Math.max(start, end) });
  const closeDead = (o, end) => {
    const dead = Math.min(end, lastActivity(events, o, end));
    push('agents', o, o.start, dead);
    push('dead_agent', o, dead, end);
  };
  const doneAt = (o, end) => {
    const hit = events.find((e) => e._ms >= o.start && e._ms <= end && ((e.type === 'agent' && e.action === 'stop' && o.agent_id && e.agent_id === o.agent_id) || (e.type === 'report' && e.task_id === o.task_id)));
    return hit ? hit._ms : end;
  };
  for (const e of events) {
    const key = e.task_id || e.agent_id || '?';
    if (e.type === 'dispatch' && e.relaunch) {
      const o = open.get(key);
      if (o) { open.delete(key); closeDead(o, e._ms); }
      open.set(key, { task_id: key, agent_id: null, start: e._ms });
      continue;
    }
    if (e.type !== 'lock') continue;
    if (e.action === 'acquired' || e.action === 'bound') {
      const o = open.get(key);
      if (!o) open.set(key, { task_id: key, agent_id: e.agent_id ?? null, start: e._ms });
      else if (!o.agent_id && e.agent_id) o.agent_id = e.agent_id;
    } else if (e.action === 'released' || e.action === 'speculative' || e.action === 'zombie' || e.action === 'stale' || e.action === 'orphaned') {
      const o = open.get(key);
      if (!o) continue;
      open.delete(key);
      if (e.action === 'stale' || e.action === 'orphaned') closeDead(o, e._ms);
      else push('agents', o, o.start, e.action === 'zombie' ? doneAt(o, e._ms) : e._ms);
    }
  }
  for (const o of open.values()) push('agents', o, o.start, endMs);
  return out;
}

/** Index of the last event at or before `ms` in the time-sorted list, or -1. */
function lastEventAtOrBefore(events, ms) {
  let lo = 0;
  let hi = events.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid]._ms <= ms) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/**
 * Attribute the workflow's wall time to the wait buckets (see the notes above). Returns
 * { window: { start, end, ms, completed }, workflow_state, buckets: { <bucket>: { ms, minutes, percent } },
 *   longest_waits: [{ bucket, start, end, minutes, waited_for }] (up to five, longest first) }.
 * Reads the event log (rotated logs too), state.json and inbox.json. Pure apart from those reads.
 */
export function waitsTiming(root, { now = new Date().toISOString() } = {}) {
  const nowMs = Date.parse(now);
  const state = safely(() => loadState(root), null);
  const history = (state?.history || []).map((h) => ({ at: Date.parse(h.at), to: h.to })).filter((h) => Number.isFinite(h.at)).sort((a, b) => a.at - b.at);
  const events = safely(() => readEvents(root, { all: true }), []).map((e) => ({ ...e, _ms: Date.parse(e.ts) })).filter((e) => Number.isFinite(e._ms)).sort((a, b) => a._ms - b._ms || (a.seq ?? 0) - (b.seq ?? 0));
  const startMs = history[0]?.at ?? events[0]?._ms ?? null;
  const zero = Object.fromEntries(WAIT_BUCKETS.map((b) => [b, { ms: 0, minutes: 0, percent: 0 }]));
  if (startMs === null) return { window: null, workflow_state: state?.state ?? null, buckets: zero, longest_waits: [] };
  const completedAt = history.find((h) => h.to === 'COMPLETED' && h.at >= startMs)?.at ?? null;
  const endMs = completedAt ?? Math.max(nowMs, events.at(-1)?._ms ?? nowMs, startMs);
  const clip = (iv) => ({ ...iv, start: Math.max(startMs, iv.start), end: Math.min(endMs, iv.end) });
  const intervals = [];

  for (const iv of lockIntervals(events, endMs)) intervals.push({ ...clip(iv), label: iv.bucket === 'dead_agent' ? `dead agent on ${iv.task_id}` : `agent on ${iv.task_id}` });
  for (let i = 0; i < history.length; i++) {
    if (WAIT_STATES.has(history[i].to)) intervals.push({ ...clip({ bucket: 'waiting_for_developer', start: history[i].at, end: history[i + 1]?.at ?? endMs }), label: `state ${history[i].to}` });
  }
  let parkAt = null;
  for (const e of events) {
    if (e.type !== 'clock') continue;
    if (e.action === 'parked') parkAt = e._ms;
    else if (e.action === 'started' && parkAt !== null) {
      intervals.push({ ...clip({ bucket: 'waiting_for_developer', start: parkAt, end: e._ms }), label: 'verify clock parked' });
      parkAt = null;
    }
  }
  if (parkAt !== null) intervals.push({ ...clip({ bucket: 'waiting_for_developer', start: parkAt, end: endMs }), label: 'verify clock parked' });
  // The developer's wait: an item opened until it is answered (inbox_open to inbox_answer; inbox.json fills in what the
  // events no longer hold). Only items that block work count, so a note the developer can answer later is not a wait.
  const asked = new Map();
  for (const e of events) {
    if (e.type === 'inbox_open') asked.set(e.id, { id: e.id, kind: e.kind, blocks: e.blocks, start: e._ms, end: null });
    else if (e.type === 'inbox_answer' && asked.has(e.id) && asked.get(e.id).end === null) asked.get(e.id).end = e._ms;
  }
  for (const it of safely(() => loadInbox(root).items, [])) {
    const start = Date.parse(it.created_at);
    if (!Number.isFinite(start)) continue;
    const answered = it.status === 'answered' && Number.isFinite(Date.parse(it.answer?.at)) ? Date.parse(it.answer.at) : null;
    const prev = asked.get(it.id);
    asked.set(it.id, { id: it.id, kind: it.kind, blocks: it.blocks, start, end: answered ?? (it.status === 'answered' ? prev?.end ?? null : null) });
  }
  for (const it of asked.values()) {
    const blocking = (Array.isArray(it.blocks) && it.blocks.length > 0) || BLOCKING_KINDS.has(it.kind);
    if (blocking) intervals.push({ ...clip({ bucket: 'waiting_for_developer', start: it.start, end: it.end ?? endMs }), label: `${it.id} (${it.kind})` });
  }

  // Every boundary of every interval and event splits the window into slices that share one classification.
  const bounds = new Set([startMs, endMs]);
  for (const iv of intervals) { bounds.add(iv.start); bounds.add(iv.end); }
  for (const e of events) if (e._ms > startMs && e._ms < endMs) bounds.add(e._ms);
  for (const h of history) if (h.at > startMs && h.at < endMs) bounds.add(h.at);
  const points = [...bounds].filter((t) => Number.isFinite(t) && t >= startMs && t <= endMs).sort((a, b) => a - b);

  const slices = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (b <= a) continue;
    const mid = a + (b - a) / 2;
    const covering = intervals.filter((iv) => iv.start <= mid && mid < iv.end);
    const dead = covering.filter((iv) => iv.bucket === 'dead_agent');
    const busy = covering.filter((iv) => iv.bucket === 'agents');
    const waiting = covering.filter((iv) => iv.bucket === 'waiting_for_developer');
    if (dead.length) slices.push({ a, b, bucket: 'dead_agent', labels: dead.map((x) => x.label) });
    else if (busy.length) slices.push({ a, b, bucket: 'agents', labels: busy.map((x) => x.label) });
    else if (waiting.length) slices.push({ a, b, bucket: 'waiting_for_developer', labels: waiting.map((x) => x.label) });
    else {
      // The gap between two events: idle when long or when it follows a stall, else orchestrator activity.
      const at = lastEventAtOrBefore(events, mid);
      const prev = at >= 0 ? events[at] : null;
      const next = events[at + 1] ?? null;
      const gapStart = prev?._ms ?? startMs;
      const gapEnd = next?._ms ?? endMs;
      if (prev?.type === 'stall') slices.push({ a, b, bucket: 'idle', labels: ['idle after a stall (Stop hook)'] });
      else if (gapEnd - gapStart >= IDLE_GAP_MS) slices.push({ a, b, bucket: 'idle', labels: [`no activity for ${minutesOf(gapEnd - gapStart)} min after ${prev ? prev.type : 'workflow start'}`] });
      else slices.push({ a, b, bucket: 'orchestrator', labels: [] });
    }
  }

  // Contiguous slices of one bucket make a run; the waiting runs are the candidates for the five longest.
  const runs = [];
  for (const s of slices) {
    const last = runs.at(-1);
    if (last && last.bucket === s.bucket && last.end === s.a) {
      last.end = s.b;
      for (const l of s.labels) if (!last.labels.includes(l)) last.labels.push(l);
    } else runs.push({ bucket: s.bucket, start: s.a, end: s.b, labels: [...s.labels] });
  }
  const total = endMs - startMs;
  const buckets = {};
  for (const b of WAIT_BUCKETS) {
    const ms = slices.filter((s) => s.bucket === b).reduce((n, s) => n + (s.b - s.a), 0);
    buckets[b] = { ms, minutes: minutesOf(ms), percent: total ? round1((ms / total) * 100) : 0 };
  }
  const longest = runs.filter((r) => WAITING_RUN_BUCKETS.has(r.bucket))
    .sort((x, y) => (y.end - y.start) - (x.end - x.start) || x.start - y.start).slice(0, LONGEST)
    .map((r) => ({ bucket: r.bucket, start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString(), minutes: minutesOf(r.end - r.start), waited_for: r.labels.join('; ') || r.bucket }));
  return {
    window: { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(), ms: total, completed: Boolean(completedAt) },
    workflow_state: state?.state ?? null,
    buckets,
    longest_waits: longest,
  };
}

/** Text of the `--waits` section: the buckets in minutes and percent, then the five longest waits. */
export function renderWaits(w) {
  if (!w?.window) return 'Where the time went waiting: no workflow history yet.';
  const head = `Where the time went (${fmt(w.window.ms)} from ${w.window.start}${w.window.completed ? ' to COMPLETED' : ' to now'}):`;
  const lines = [head];
  for (const b of WAIT_BUCKETS) {
    const v = w.buckets[b];
    lines.push(`  ${b.padEnd(21)} ${fmt(v.ms).padStart(8)}  ${v.minutes.toFixed(1).padStart(7)} min  ${v.percent.toFixed(1).padStart(5)}%`);
  }
  if (w.longest_waits.length) {
    lines.push('', 'Five longest waits:');
    for (const r of w.longest_waits) lines.push(`  ${fmt(r.minutes * 60000).padStart(8)}  ${r.bucket.padEnd(21)} ${r.start}  ${r.waited_for}`);
  } else lines.push('', 'No waits longer than a moment.');
  return lines.join('\n');
}
