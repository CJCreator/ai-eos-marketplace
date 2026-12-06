// Explicit-state model checker for tests: breadth-first search over a state space, with invariant checks and the
// shortest counterexample trace. No dependencies; nothing here knows about AI-EOS, so any plugin's tests can use it.
//
// API
//   explore({ initial, actions, invariants, key, maxStates, maxDepth }) -> result           (synchronous)
//     initial     one state, or an array of initial states. A state is any JSON-serialisable value.
//     actions     (state) -> [{ label, next }]   every enabled move from `state`. `next` is the successor state.
//                 It must not mutate `state`. A move that is refused simply does not appear in the list.
//     invariants  [{ name, check }]   check(state) returns true / undefined when the invariant holds, and false or a
//                 string (the reason) when it is violated. Checked on every reached state, initial ones included.
//     key         (state) -> string   identity of a state (default: canonical JSON with sorted keys). Two states with
//                 the same key are the same node: give an abstraction here to merge states that differ only in
//                 fields the invariants do not read (timestamps, ids).
//     maxStates   stop after this many distinct states (default 100000). maxDepth: do not expand deeper (default Infinity).
//   result
//     states, edges   counts.   depth: the largest BFS depth reached.
//     complete    true when every reachable state was expanded (no cap hit). Only then is "no violation" a proof for
//                 the model; with complete === false it is a bounded result ("holds up to depth/states N").
//     violation   null, or { invariant, reason, trace, state }: the FIRST violation in BFS order, so `trace` (the action
//                 labels from an initial state) is a shortest one for that invariant set.
//     violations  the first (shortest) violation per invariant name. The search goes on after a violation unless
//                 stopOnViolation: true is passed.
//     graph       { nodes: Map(key -> { state, depth, parent, label, out: [{ label, to }], full }) } plus the helpers below.
//                 full is true when the node was expanded and none of its successors was dropped by a cap; in a
//                 capped run ask "which moves does this state have" only of full nodes.
//   graph helpers (all work on what was explored)
//     traceTo(key)            action labels from an initial state to that node (shortest).
//     find(pred)              the first node (BFS order) whose state satisfies pred, or null.
//     deadEnds()              fully expanded states with no outgoing move.
//     cannotReach(pred)       states from which no state satisfying pred is reachable (backward reachability).
//                             Meaningful only when complete === true.
//                             cannotReach(isTerminal) empty  <=>  "from every state a terminal state is reachable".
//   canonical(value)          the default key: JSON with object keys sorted.
//   mulberry32(seed)          small seeded PRNG (() -> [0,1)) for reproducible random checks.

export function canonical(value) {
  return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
    : v));
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function explore({ initial, actions, invariants = [], key = canonical, maxStates = 100000, maxDepth = Infinity, stopOnViolation = false }) {
  const nodes = new Map();
  const queue = [];
  const violations = new Map();
  let edges = 0;
  let depth = 0;
  let complete = true;
  let stopped = false;

  const traceTo = (k) => {
    const labels = [];
    for (let n = nodes.get(k); n && n.parent !== null; n = nodes.get(n.parent)) labels.push(n.label);
    return labels.reverse();
  };
  const visit = (state, parent, label, d) => {
    const k = key(state);
    if (nodes.has(k)) return k;
    if (nodes.size >= maxStates) { complete = false; return null; }
    nodes.set(k, { state, depth: d, parent, label, out: [], full: false });
    if (d > depth) depth = d;
    for (const inv of invariants) {
      if (violations.has(inv.name)) continue;
      const r = inv.check(state);
      if (r === false || typeof r === 'string') {
        violations.set(inv.name, { invariant: inv.name, reason: typeof r === 'string' ? r : 'violated', trace: traceTo(k), state });
        if (stopOnViolation) stopped = true;
      }
    }
    queue.push(k);
    return k;
  };

  for (const s of Array.isArray(initial) ? initial : [initial]) visit(s, null, null, 0);
  for (let head = 0; head < queue.length && !stopped; head += 1) {
    const k = queue[head];
    const node = nodes.get(k);
    if (node.depth >= maxDepth) { complete = false; continue; }
    node.full = true;
    for (const { label, next } of actions(node.state)) {
      const to = visit(next, k, label, node.depth + 1);
      if (to === null) { node.full = false; continue; }
      edges += 1;
      node.out.push({ label, to });
      if (stopped) break;
    }
  }
  if (stopped) complete = false;

  const graph = {
    nodes,
    traceTo,
    find(pred) {
      for (const k of queue) if (pred(nodes.get(k).state)) return { key: k, ...nodes.get(k) };
      return null;
    },
    deadEnds() {
      return queue.filter((k) => nodes.get(k).full && nodes.get(k).out.length === 0).map((k) => nodes.get(k).state);
    },
    cannotReach(pred) {
      const back = new Map();
      for (const [k, n] of nodes) for (const e of n.out) (back.get(e.to) ?? back.set(e.to, []).get(e.to)).push(k);
      const good = new Set(queue.filter((k) => pred(nodes.get(k).state)));
      const work = [...good];
      while (work.length) {
        for (const p of back.get(work.pop()) || []) if (!good.has(p)) { good.add(p); work.push(p); }
      }
      return queue.filter((k) => !good.has(k)).map((k) => nodes.get(k).state);
    },
  };
  const all = [...violations.values()].sort((a, b) => a.trace.length - b.trace.length);
  return { states: nodes.size, edges, depth, complete, violation: all[0] ?? null, violations: all, graph };
}
