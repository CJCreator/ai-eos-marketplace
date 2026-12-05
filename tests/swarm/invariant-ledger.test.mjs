// Model check of the swarm ledger's state machine, driving the REAL ledger.mjs commands.
//
// A state is the ledger JSON (minus the log and timestamps) plus whether the user has replied since ask-merge.
// Every move is one runCli call in a temp project, so the code under test is the code that ships. A refused
// command is not a move. The search is exhaustive for each small plan below: "PROVED for model" means no
// reachable state breaks an invariant. The model leaves out: abort (always available as a user escape, so the
// "nothing is stranded" check runs without it), usage/handle/adopt (they change no state the invariants read),
// limits and amend, and agent names beyond one author and one verifier (review by the author is still tried).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli, load, nextActions } from '../../plugins/swarm-orchestrator/scripts/ledger.mjs';
import { explore, canonical } from '../helpers/explore.mjs';

delete process.env.SWARM_ROOT;
delete process.env.CLAUDE_PROJECT_DIR;

// MC_FULL=1 searches every state (about 100k for two items: minutes, not the 3 s test budget). Otherwise the search
// stops at CAP states, and the result is a bounded one. MC_MAX_STATES overrides the cap.
const FULL = process.env.MC_FULL === '1';
const CAP = Number(process.env.MC_MAX_STATES) || (FULL ? 5000000 : 100);
const MAX_FAILED = 2; // ledger.mjs MAX_FAILED_VERDICTS
const AUTHOR = 'a';
const VERIFIER = 'b';
const MERGE_MARK = '.merge-turn-ended'; // ledger.mjs MERGE_TURN_MARK

const PLANS = {
  twoIndependent: { items: [
    { id: 'alpha', title: 'Alpha', files: ['src/alpha'], check: 'npm test -- alpha' },
    { id: 'beta', title: 'Beta', files: ['src/beta'], check: 'npm test -- beta' },
  ] },
  twoAfter: { items: [
    { id: 'alpha', title: 'Alpha', files: ['src/alpha'], check: 'npm test -- alpha' },
    { id: 'beta', title: 'Beta', files: ['src/beta'], check: 'npm test -- beta', needs: ['alpha'] },
  ] },
  threeMixed: { items: [
    { id: 'alpha', title: 'Alpha', files: ['src/alpha'], check: 'npm test -- alpha' },
    { id: 'beta', title: 'Beta', files: ['src/beta'], check: 'npm test -- beta', needs: ['alpha'] },
    { id: 'gamma', title: 'Gamma', files: ['src/gamma'], check: 'npm test -- gamma' },
  ] },
};

// Strip what the invariants do not read, so the search does not split states on timestamps or log lines.
function toState(L, replied) {
  const copy = JSON.parse(JSON.stringify(L));
  delete copy.run.log; delete copy.run.updated_at; delete copy.run.started_at;
  for (const i of copy.items) if (i.worker) delete i.worker.at;
  for (const i of copy.items) for (const v of i.verdicts) delete v.at;
  return { L: copy, replied };
}

// The identity of a state: everything a move's refusal or result, or an invariant, can depend on.
// Verdicts: reopen and a new pass can repeat forever, so the list grows without bound. The key keeps the set of
// distinct verdicts and the last one, which is all the invariants and the moves read.
const verdictTag = (v) => `${v.verdict}:${v.by}:${v.command ? 1 : 0}:${v.output ? 1 : 0}`;
function keyOf({ L, replied }) {
  const r = L.run;
  return canonical({
    status: r.status,
    waiting: r.waiting ? (r.waiting.question ? 'q' : 'noq') : null,
    fc: r.final_check.state,
    merge: [r.merge.asked, r.merge.approved, r.merge.declined],
    agents: r.agents,
    replied,
    items: L.items.map((i) => [
      i.id, i.state, i.attempts, i.author, i.verifier_agent, i.model, i.verifier_model, i.merged, i.after.join(','),
      i.files.join(','), i.worker ? 'w' : '-',
      i.waiting ? [i.waiting.question ? 'q' : 'noq', i.waiting.was ?? null] : null,
      [...new Set(i.verdicts.map(verdictTag))].sort().join('|'),
      i.verdicts.length ? verdictTag(i.verdicts.at(-1)) : '-',
      i.model_history.filter((h) => h.by !== 'user' && h.role === 'author').length,
      i.model_history.filter((h) => h.by !== 'user' && h.role === 'verifier').length,
    ]),
  });
}

function actionArgs(ids, git) {
  const acts = [];
  for (const id of ids) {
    acts.push([`start ${id}`, ['start', id, '--agent', AUTHOR]]);
    acts.push([`built ${id}`, ['built', id, '--report', 'implemented', '--branch', `swarm/${id}`]]);
    acts.push([`review ${id} by verifier`, ['review', id, '--agent', VERIFIER]]);
    acts.push([`review ${id} by its author`, ['review', id, '--agent', AUTHOR]]);
    acts.push([`verdict pass ${id}`, ['verdict', id, '--pass', '--command', 'npm test', '--output', 'all passed']]);
    acts.push([`verdict fail ${id}`, ['verdict', id, '--fail', '--command', 'npm test', '--output', 'one failed']]);
    acts.push([`verdict pass ${id} without output`, ['verdict', id, '--pass', '--command', 'npm test']]);
    acts.push([`requeue ${id}`, ['requeue', id, '--why', 'agent lost']]);
    acts.push([`fallback ${id}`, ['fallback', id, '--why', 'model unavailable']]);
    acts.push([`wait ${id}`, ['wait', id, '--question', 'which way?']]);
    acts.push([`answer ${id}`, ['answer', id, '--note', 'go on']]);
    acts.push([`retry ${id}`, ['retry', id, '--why', 'try again']]);
    acts.push([`reopen ${id}`, ['reopen', id, '--why', 'wrong after all']]);
    if (git) acts.push([`merged ${id}`, ['merged', id]]);
  }
  acts.push(['wait run', ['wait', '--run', '--question', 'which plan?']]);
  acts.push(['answer run', ['answer', '--run', '--note', 'ok']]);
  acts.push(['final start', ['final', '--start', '--agent', VERIFIER]]);
  acts.push(['final pass', ['final', '--pass', '--command', 'npm test', '--output', 'ok']]);
  acts.push(['final fail', ['final', '--fail', '--command', 'npm test', '--output', 'bad']]);
  acts.push(['final skip', ['final', '--skip', '--why', 'user said so', '--words', 'skip it']]);
  acts.push(['finish', ['finish']]);
  if (git) {
    acts.push(['ask-merge', ['ask-merge', '--question', 'merge into main?']]);
    acts.push(['approve-merge', ['approve-merge', '--words', 'yes, merge']]);
    acts.push(['decline-merge', ['decline-merge', '--words', 'no']]);
  }
  return acts;
}

// Explore one plan. Returns the explore result plus crashes (exceptions other than a refusal) and stranded states.
function modelCheck(plan, { git = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-model-'));
  try {
    if (git) fs.mkdirSync(path.join(dir, '.git'));
    const planFile = path.join(dir, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify({ goal: { title: 'Model check plan' }, final_check: 'npm test', ...plan }));
    const init = runCli(['init', '--plan', planFile], dir);
    assert.equal(init.code, 0, init.out);
    const ledgerFile = path.join(dir, '.swarm', 'ledger.json');
    const markFile = path.join(dir, '.swarm', MERGE_MARK);
    const initial = toState(load(dir), false);
    const ids = initial.L.items.map((i) => i.id);
    const acts = actionArgs(ids, git);
    const crashes = [];

    const writeState = (s) => {
      const disk = JSON.parse(JSON.stringify(s.L));
      disk.run.log = [];
      fs.writeFileSync(ledgerFile, JSON.stringify(disk));
      if (s.replied) fs.writeFileSync(markFile, ''); else fs.rmSync(markFile, { force: true });
    };
    const moves = (s) => {
      const out = [];
      if (s.L.run.status === 'done' || s.L.run.status === 'aborted') return out;
      for (const [label, argv] of acts) {
        writeState(s);
        let r;
        try { r = runCli(argv, dir); } catch (e) { crashes.push({ label, error: String((e && e.stack) || e), state: s }); continue; }
        if (r.code !== 0) continue; // refused: not a move
        out.push({ label, next: toState(load(dir), fs.existsSync(markFile)) });
      }
      // The user's reply to an ask-merge question: the UserPromptSubmit hook leaves the mark.
      if (s.L.run.merge.asked && s.L.run.status === 'waiting_user' && !s.replied) {
        out.push({ label: 'user replies', next: { L: s.L, replied: true } });
      }
      return out;
    };

    const invariants = [
      { name: 'verified only by a pass with command and output, never by its author', check: ({ L }) => {
        for (const i of L.items) {
          if (i.verdicts.some((v) => v.by === i.author)) return `${i.id}: a verdict was recorded by its author ${i.author}`;
          if (i.state === 'verified') {
            const last = i.verdicts.at(-1);
            if (!last || last.verdict !== 'pass' || !last.command || !last.output) return `${i.id} is verified without a passing verdict that has command and output`;
          }
        }
        return true;
      } },
      { name: 'done only when all verified and the final check passed or skipped', check: ({ L }) => {
        if (L.run.status !== 'done') return true;
        if (!L.items.every((i) => i.state === 'verified')) return 'done while an item is not verified';
        if (!['passed', 'skipped'].includes(L.run.final_check.state)) return `done with the final check ${L.run.final_check.state}`;
        if (L.run.mode === 'git' && !L.run.merge.declined && L.items.some((i) => !i.merged)) return 'done with an item not merged';
        return true;
      } },
      { name: 'nextActions never starts an item before its after list is verified', check: ({ L }) => {
        const state = Object.fromEntries(L.items.map((i) => [i.id, i.state]));
        for (const a of nextActions(L)) {
          if (!['launch-author', 'send-back', 'relaunch-author'].includes(a.do)) continue;
          const item = L.items.find((i) => i.id === a.id);
          const waiting = item.after.filter((d) => state[d] !== 'verified');
          if (waiting.length) return `${a.do} "${a.id}" while ${waiting.join(', ')} is not verified`;
        }
        return true;
      } },
      { name: 'after MAX failed checks an item is with the user, never looping', check: ({ L }) => {
        for (const i of L.items) {
          if (i.attempts > MAX_FAILED) return `${i.id} has ${i.attempts} failed checks`;
          if (i.attempts >= MAX_FAILED && !['failed', 'waiting_user'].includes(i.state)) return `${i.id} has ${i.attempts} failed checks but is ${i.state}`;
        }
        return true;
      } },
    ];

    const result = explore({ initial, actions: moves, invariants, key: keyOf, maxStates: CAP });
    const isFinal = (s) => ['done', 'aborted'].includes(s.L.run.status);
    const isWaitingWithQuestion = (s) => (s.L.run.status === 'waiting_user' && !!s.L.run.waiting?.question)
      || s.L.items.some((i) => i.state === 'waiting_user' && !!i.waiting?.question);
    const stranded = result.complete ? result.graph.cannotReach((s) => isFinal(s) || isWaitingWithQuestion(s)) : [];
    const dead = result.graph.deadEnds().filter((s) => !isFinal(s));
    return { result, crashes, stranded, dead };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function report(name, run) {
  const { result, crashes, stranded, dead } = run;
  const lines = [`${name}: states=${result.states} edges=${result.edges} depth=${result.depth} complete=${result.complete}`
    + ` stranded=${stranded.length} deadEnds(non-final)=${dead.length} crashes=${crashes.length}`];
  for (const v of result.violations) lines.push(`  violation ${v.invariant}: ${v.reason}\n    trace: ${v.trace.join(' -> ')}`);
  return lines.join('\n');
}

const cases = [
  ['two independent items, shared folder', PLANS.twoIndependent, {}],
  ['two items, beta after alpha, shared folder', PLANS.twoAfter, {}],
  ['three items (beta after alpha), shared folder', PLANS.threeMixed, {}],
  ['two independent items, git mode (merge path)', PLANS.twoIndependent, { git: true }],
];

// The known counterexample (same cause in both plans): see the regression test below. Each stays a todo until the plugin is fixed.
const SEND_BACK_BUG = 'SWARM-INV: nextActions sends back "beta" while its after item "alpha" is not verified';
const KNOWN = {
  'two items, beta after alpha, shared folder': SEND_BACK_BUG,
  'three items (beta after alpha), shared folder': SEND_BACK_BUG,
};

for (const [name, plan, opts] of cases) {
  test(`model check: ${name}`, { timeout: 120000, todo: KNOWN[name] ?? false }, () => {
    const run = modelCheck(plan, opts);
    const text = report(name, run);
    console.log(text);
    assert.equal(run.crashes.length, 0, `${text}\nfirst crash: ${run.crashes[0]?.label}\n${run.crashes[0]?.error}`);
    // Only a complete search proves anything; a capped one is reported as bounded, not as proved.
    assert.equal(run.result.violation, null, text);
    if (run.result.complete) assert.equal(run.stranded.length, 0, `${text}\nstranded example: ${canonical(run.stranded[0]?.L.run)}`);
  });
}

// SWARM-INV counterexample, minimal, on the real CLI. beta needs alpha. alpha is verified, beta is started, alpha is
// reopened and the user is asked about alpha, then beta is asked and answered. nextActions then tells the coordinator
// to send beta back, but start beta is refused: "must wait for alpha to be verified first".
test('SWARM-INV: send-back of a rework item waits for its after items (invariant 3)', { todo: KNOWN['two items, beta after alpha, shared folder'] }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-inv3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ goal: { title: 'Dependency check' }, ...PLANS.twoAfter }));
  const steps = [
    ['init', '--plan', path.join(dir, 'plan.json')],
    ['start', 'alpha', '--agent', AUTHOR],
    ['built', 'alpha', '--report', 'r', '--branch', 'swarm/alpha'],
    ['review', 'alpha', '--agent', VERIFIER],
    ['verdict', 'alpha', '--pass', '--command', 'npm test', '--output', 'ok'],
    ['start', 'beta', '--agent', AUTHOR],
    ['reopen', 'alpha', '--why', 'wrong after all'],
    ['wait', 'alpha', '--question', 'which way for alpha?'],
    ['wait', 'beta', '--question', 'which way?'],
    ['answer', 'beta', '--note', 'go on'],
  ];
  for (const argv of steps) assert.equal(runCli(argv, dir).code, 0, argv.join(' '));
  const L = load(dir);
  const sends = nextActions(L).filter((a) => a.do === 'send-back' && a.id === 'beta');
  assert.equal(sends.length, 0, `nextActions sends back beta while alpha is ${L.items[0].state}`);
});
