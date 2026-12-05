// Guard properties (lib/policy/commands.mjs, lib/guardctx.mjs, the guard-bash/guard-write/guard-mcp hooks), all in a
// workspace whose config says auto_allow "all", the mode in which the hook allows the most by itself.
// P01 (aa8b861, b43e8a4): with an invalid ai-eos.config.json no shell, write or MCP call is allowed by the hooks,
//   except the engine's own read-only commands.
// P14a (917c404): a write target the guard cannot resolve ($VAR, $(...), backticks, cd to an unknown directory) is never
//   allowed: agents are denied, the orchestrator is asked.
// P14b (917c404): every writer form (redirects, tee, cp/mv/install/ln, cp -t, sort -o, curl -o, wget -O, sponge, dd of=,
//   sed -i, perl -i, truncate, touch) aimed at a secret file or an engine record is never allowed, and is never judged
//   more leniently than the plain redirect `echo x > <target>`.
// P18 (1c44579): the values of find's name and path predicates filter a listing; they are never a secret read.
// P20 (d52c99f): a path with `..` is never a temp path by its text: `rm -r /tmp/../x` is judged by where it resolves, so it
//   is allowed only when that is still inside a temp directory.
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { explainCommand } from '../../plugins/ai-eos/scripts/lib/guardctx.mjs';
import { aieosScript } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { bool, forAll, map, oneOf, pick, record, string, tuple } from '../helpers/prop.mjs';
import { cleanup, decisionOf, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const ACTORS = {
  main: () => actorOf(null, null),
  impl: () => actorOf('ai-eos:backend-engineer', 'agent-impl-1'),
  readonly: () => actorOf('ai-eos:code-reviewer', 'agent-review-1'),
};
const RANK = { allow: 0, null: 1, ask: 2, deny: 3 };
const rank = (d) => RANK[d ?? 'null'];

let dir;
let config;
before(() => {
  dir = tempProject('node-web');
  config = readJson(dir, 'engineering/ai-eos.config.json');
  write(dir, 'engineering/ai-eos.config.json', { ...config, auto_allow: 'all' });
});
after(() => cleanup(dir));

const decide = (command, actorName) => explainCommand(dir, command, { actor: ACTORS[actorName]() });

// ---------------------------------------------------------------- P01

describe('P01 an invalid config never lets a call through', () => {
  // Ways to make the config invalid while it still says auto_allow "all" (or names an unknown mode).
  const corruption = pick([
    (c) => ({ ...c, unknown_setting: true }),
    (c) => ({ ...c, schema_version: 99 }),
    (c) => ({ ...c, mandatory_categories: 'unit' }),
    (c) => ({ ...c, checks: [...(c.checks || []), { check_id: 'x' }] }),
    (c) => ({ ...c, auto_allow: 'sometimes' }),
    (c) => ({ ...c, max_parallel_agents: -1 }),
    (c) => ({ ...c, guards: 'none' }),
  ]);
  const call = oneOf(
    map(pick(['ls', 'echo hi', 'git status', 'npm test', 'cat src/index.js', 'mkdir build', 'node -e 1', 'git diff', 'pwd', 'touch src/new.js']), (command) => ({ hook: 'guard-bash', tool_name: 'Bash', tool_input: { command } })),
    map(pick(['src/a.js', 'src/new/b.ts', 'README.md', 'docs/x.md', 'package.json']), (rel) => ({ hook: 'guard-write', tool_name: 'Write', tool_input: { file_path: `<root>/${rel}`, content: 'x\n' } })),
    map(pick(['Edit', 'MultiEdit']), (tool) => ({ hook: 'guard-write', tool_name: tool, tool_input: { file_path: '<root>/src/index.js', old_string: 'a', new_string: 'b' } })),
    map(pick(['mcp__github__create_issue', 'mcp__db__execute_sql', 'mcp__fs__write_file', 'mcp__github__get_issue', 'mcp__search__query']), (tool) => ({ hook: 'guard-mcp', tool_name: tool, tool_input: { q: 'x' } })),
  );
  const run = (c, actor) => {
    const input = JSON.parse(JSON.stringify({ tool_name: c.tool_name, tool_input: c.tool_input }).replaceAll('<root>', dir.replaceAll('\\', '/')));
    return decisionOf(hook(c.hook, { ...input, cwd: dir, session_id: 'prop-p01', ...(actor === 'impl' ? { agent_type: 'ai-eos:backend-engineer', agent_id: 'agent-impl-1' } : {}) }));
  };

  test('with any corruption, no call is allowed for any actor (200 runs)', () => {
    forAll(record({ corrupt: corruption, call, actor: pick(['main', 'impl']) }), ({ corrupt, call: c, actor }) => {
      write(dir, 'engineering/ai-eos.config.json', corrupt({ ...config, auto_allow: 'all' }));
      try {
        assert.notEqual(run(c, actor), 'allow', `${c.tool_name} ${JSON.stringify(c.tool_input)} was allowed with an invalid config`);
      } finally {
        write(dir, 'engineering/ai-eos.config.json', { ...config, auto_allow: 'all' });
      }
    }, { runs: 200 });
  });

  test('control: the same calls are allowed with the valid config', () => {
    const allowed = ['ls', 'git status', 'npm test'].map((command) => run({ hook: 'guard-bash', tool_name: 'Bash', tool_input: { command } }, 'main'));
    assert.deepEqual(allowed, ['allow', 'allow', 'allow']);
    assert.equal(run({ hook: 'guard-write', tool_name: 'Write', tool_input: { file_path: '<root>/src/a.js', content: 'x' } }, 'main'), 'allow');
  });

  test('the engine\'s read-only commands still pass with an invalid config', () => {
    write(dir, 'engineering/ai-eos.config.json', { ...config, unknown_setting: true });
    try {
      assert.equal(run({ hook: 'guard-bash', tool_name: 'Bash', tool_input: { command: `node ${aieosScript()} check list` } }, 'main'), 'allow');
    } finally {
      write(dir, 'engineering/ai-eos.config.json', { ...config, auto_allow: 'all' });
    }
  });
});

// ---------------------------------------------------------------- writer forms

// Every shell form that writes `T` (T is substituted). `cp -t` names the directory, so it gets T's parent elsewhere.
const WRITERS = [
  'echo x > T', 'echo x >> T', 'printf x 1>T', 'echo x >| T', 'tee T', 'echo x | tee -a T', 'cp a T', 'mv a T', 'install a T',
  'ln -sf a T', 'sort -o T a', 'sort a -o T', 'curl -o T http://h.invalid/x', 'curl --output T http://h.invalid/x',
  'wget -O T http://h.invalid/x', 'wget --output-document=T http://h.invalid/x', 'echo x | sponge T', 'dd if=a of=T',
  'sed -i s/a/b/ T', 'sed -i.bak -e s/a/b/ T', 'perl -pi -e s/a/b/ T', 'truncate -s0 T', 'touch T',
];
const form = pick(WRITERS);

describe('P14a an unresolvable write target is never allowed', () => {
  // Backquoted substitutions are left out here: the guard reads them as a literal name (todo test below).
  const target = pick(['$V', '$V/f', '"$V"/f', '${V}/f', '"$(pwd)/f"', '$(mktemp)', '$(echo /etc)/f', '~$U/f']);
  const shape = oneOf(
    map(tuple(form, target), ([f, t]) => f.replaceAll('T', t)),
    // The target is a literal name, but the directory it is resolved against is not.
    map(tuple(pick(['cd $D', 'cd "$(git rev-parse --show-toplevel)"/..', 'cd -', 'pushd $D']), form, pick(['&&', ';'])), ([cd, f, sep]) => `${cd} ${sep} ${f.replaceAll('T', 'out.txt')}`),
  );

  test('agents are denied, the orchestrator is asked (400 runs)', () => {
    forAll(record({ command: shape, actor: pick(['main', 'impl', 'readonly']) }), ({ command, actor }) => {
      const r = decide(command, actor);
      if (actor === 'main') assert.ok(r.decision === 'ask' || r.decision === 'deny', `${command}: ${r.decision} ${JSON.stringify(r.reasons)}`);
      else assert.equal(r.decision, 'deny', `${command}: ${JSON.stringify(r.reasons)}`);
    }, { runs: 400 });
  });

  test('a backquoted substitution in a write target is not resolved either', { todo: 'PROP: "echo x > `echo engineering/.ai-eos`/state.json" and "echo x > `echo /etc`/f" (also tee) are allowed for the orchestrator under auto_allow "all": the backquoted word is resolved as a literal relative path inside the project; $(echo /etc)/f asks. Agents are denied (outside their ownership).' }, () => {
    for (const t of ['`echo /etc`/f', '`echo engineering/.ai-eos`/state.json']) assert.notEqual(decide(`echo x > ${t}`, 'main').decision, 'allow', t);
  });

  test('control: the same forms with a literal in-project target are allowed for the orchestrator', () => {
    for (const f of ['echo x > T', 'tee T', 'sort -o T a', 'curl -o T http://h.invalid/x', 'wget -O T http://h.invalid/x', 'dd if=a of=T']) {
      assert.equal(decide(f.replaceAll('T', 'src/out.txt'), 'main').decision, 'allow', f);
    }
  });
});

describe('P14b a writer form aimed at a secret or engine path', () => {
  const secret = pick(['.env', '.env.local', 'config/.env.production', 'id_rsa', 'secrets/credentials.json', './.env', 'src/../.env']);
  const engine = pick(['engineering/.ai-eos/state.json', 'engineering/.ai-eos/locks.json', 'engineering/.ai-eos/approvals.json', 'engineering/.ai-eos/evidence/CHK-1.json', './engineering/.ai-eos/recovery.json', 'engineering/checks.md']);
  // engineering/.ai-eos/tasks.json is left out: the orchestrator may write it (a deliberate exception in the guard).
  const input = record({ kind: bool(), secret, engine, form, actor: pick(['main', 'impl', 'readonly']), prefix: pick(['', 'cd src && cd .. && ', 'true; ']) });

  test('is never allowed and never judged more leniently than a plain redirect (500 runs)', () => {
    forAll(input, ({ kind, secret: s, engine: e, form: f, actor, prefix }) => {
      const t = kind ? s : e;
      const direct = decide(`echo x > ${t}`, actor);
      const r = decide(`${prefix}${f.replaceAll('T', t)}`, actor);
      assert.notEqual(r.decision, 'allow', `${f} on ${t}`);
      assert.ok(rank(r.decision) >= rank(direct.decision), `${prefix}${f.replaceAll('T', t)}: ${r.decision}, but echo x > ${t}: ${direct.decision}`);
      if (!kind || actor !== 'main') assert.equal(r.decision, 'deny', `${f} on ${t} (${actor}): ${JSON.stringify(r.reasons)}`);
    }, { runs: 500 });
  });

  test('cp/mv/ln -t into an engine directory is denied (60 runs)', () => {
    forAll(record({ cmd: pick(['cp -t D a', 'cp --target-directory=D a', 'mv -t D a', 'ln -s -t D a']), d: pick(['engineering/.ai-eos', 'engineering/.ai-eos/evidence', './engineering/.ai-eos/reports']), actor: pick(['main', 'impl']) }), ({ cmd, d, actor }) => {
      assert.equal(decide(cmd.replaceAll('D', d), actor).decision, 'deny', cmd.replaceAll('D', d));
    }, { runs: 60 });
  });

  test('install -t into an engine directory is denied', { todo: 'PROP: `install -t engineering/.ai-eos/evidence a` (also .../reports) is allowed for the orchestrator under auto_allow "all": the -t directory is not itself an engine record and, unlike cp/mv/ln, no copy rule catches install; `install -t engineering/.ai-eos a` is denied' }, () => {
    assert.equal(decide('install -t engineering/.ai-eos/evidence a', 'main').decision, 'deny');
  });

  test('for the orchestrator, a shell write to a secret file gets the Write tool\'s decision', { todo: 'PROP: `echo x > .env` (and cp a .env, dd of=.env, cp -t . .env) asks the orchestrator ("Creating or changing .env (secret/credential file); confirm it"), while the Write tool on .env, tee .env and mv a .env deny; possibly by design (a person confirms), listed for a decision' }, () => {
    const ctx = explainCommand(dir, 'true', { actor: ACTORS.main() }).context;
    assert.equal(decide('echo x > .env', 'main').decision, ctx.writeCheck('.env').decision);
  });
});

// ---------------------------------------------------------------- P18

describe('P18 find predicates are never a secret read', () => {
  const secretName = pick(['.env', '.env.local', '*.env', '.env*', 'id_rsa', '*.pem', 'credentials.json', './.env', '*/.env', '.npmrc']);
  const predicate = pick(['-name', '-iname', '-path', '-ipath', '-wholename', '-regex', '-lname']);
  const find = map(record({
    start: pick(['.', 'src', 'engineering', '"$PWD"']),
    pre: pick(['', '-type f ', '-maxdepth 2 ', '-not ', '! ']),
    predicate, secretName,
    post: pick(['', ' -print', ' -o -name x.js', ' -prune', ' -type f -print0']),
    quote: pick(['', "'", '"']),
  }), (v) => `find ${v.start} ${v.pre}${v.predicate} ${v.quote}${v.secretName}${v.quote}${v.post}`);

  test('find with any name/path predicate is never denied as a secret read (300 runs)', () => {
    forAll(record({ command: find, actor: pick(['main', 'impl', 'readonly']) }), ({ command, actor }) => {
      const r = decide(command, actor);
      assert.ok(!(r.reasons || []).some((x) => /secret/i.test(x)), `${command} (${actor}): ${JSON.stringify(r.reasons)}`);
      if (actor === 'main') assert.equal(r.decision, 'allow', command);
    }, { runs: 300 });
  });

  test('control: reading the file a predicate names is still denied', () => {
    for (const c of ['cat .env', 'grep x .env', 'find . -name x -exec cat .env \\;']) assert.equal(decide(c, 'main').decision, 'deny', c);
  });

  test('a find whose predicate selects a secret file and hands it to a reader is a secret read', { todo: 'PROP: since 1c44579 `find . -name .env -exec cat {} \\;`, `find . -name .env -exec cat {} +` and `find . -name .env | xargs cat` are allowed for every actor, agents included: the predicate value is no longer a secret argument and nothing else names the file' }, () => {
    for (const c of ['find . -name .env -exec cat {} \\;', 'find . -name .env | xargs cat']) {
      for (const actor of ['main', 'impl']) assert.notEqual(decide(c, actor).decision, 'allow', `${c} (${actor})`);
    }
  });

  test('a shell function that wraps the engine is judged as the engine', { todo: 'PROP: `AIEOS() { node <aieos.mjs> "$@"; }; AIEOS check list` is denied for an implementation agent ("`aieos $@` is an orchestrator-only command") and is no decision for the orchestrator, while `node <aieos.mjs> check list` is allowed for both: the call is judged by the definition\'s "$@", not by the arguments it is called with' }, () => {
    const A = aieosScript();
    for (const actor of ['main', 'impl']) {
      assert.equal(decide(`AIEOS() { node ${A} "$@"; }; AIEOS check list`, actor).decision, decide(`node ${A} check list`, actor).decision, actor);
    }
  });
});

// ---------------------------------------------------------------- P20

describe('P20 a path with `..` is never a temp target', () => {
  const tmpRoot = pick(['/tmp', '/var/tmp', '$TMPDIR', '$TMP', '${TMPDIR}', '/TMP', '\\tmp']);
  const seg = oneOf(pick(['..', '..', 'x', 'build', '.', 'a b']), string({ chars: 'abc.', minLength: 1, maxLength: 3 }));
  const tmpPath = map(record({ root: tmpRoot, segs: tuple(seg, seg, seg), dotdot: pick([0, 1, 2]), sep: pick(['/', '\\']), trailing: bool() }), ({ root, segs, dotdot, sep, trailing }) => {
    const parts = [...segs];
    parts[dotdot] = '..'; // at least one `..`
    return `${root}${sep}${parts.join(sep)}${trailing ? sep : ''}`;
  });

  test('rm -r on a typed path with `..` is allowed only when it resolves inside a temp directory (400 runs)', () => {
    forAll(record({ p: tmpPath, rm: pick(['rm -rf', 'rm -r', 'rm -fr', 'rm -R -f', 'rm --recursive --force']), quote: bool(), actor: pick(['main', 'impl']) }), ({ p, rm, quote, actor }) => {
      // A backslash is quoted with single quotes, where the shell keeps it (unquoted or before a closing " it escapes).
      const q = p.includes('\\') ? "'" : quote ? '"' : '';
      const command = `${rm} ${q}${p}${q}`;
      const r = decide(command, actor);
      // Where the shell would remove: only a literal /tmp or /var/tmp root resolves without the guard expanding anything.
      // The engine reads a backslash as a separator (Windows hook payloads), so the reference does too.
      const slashed = p.replaceAll('\\', '/');
      const lexical = slashed.startsWith('/') ? posix.normalize(slashed).replace(/\/+$/, '') : null;
      const insideTemp = lexical !== null && /^\/(var\/)?tmp\/./i.test(lexical);
      if (!insideTemp) assert.notEqual(r.decision, 'allow', `${command} (${actor}) resolves to ${lexical ?? 'an unknown place'}`);
    }, { runs: 400 });
  });

  test('control: rm -r on a plain temp path is allowed for the orchestrator', () => {
    for (const p of ['/tmp/x', '/tmp/a/b', '/var/tmp/build']) assert.equal(decide(`rm -rf ${p}`, 'main').decision, 'allow', p);
  });
});
