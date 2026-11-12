// G4 matcher changes (autopilot guard blocking): scoped delete/discard concerns, branch -d category,
// scoped recursive search, template env files, deploy classifier, dependency/db matchers,
// docker compose config, short-flag parsing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULTS } from '../../plugins/ai-eos/scripts/lib/config.mjs';
import { toPosix } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { actorOf, evaluateCommand } from '../../plugins/ai-eos/scripts/lib/policy.mjs';
import { hasShortFlag } from '../../plugins/ai-eos/scripts/lib/policy/args.mjs';

const ROOT = toPosix(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'g4-'))));
fs.mkdirSync(path.join(ROOT, 'src/server/routes'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'lib'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'config'), { recursive: true });
fs.writeFileSync(path.join(ROOT, '.env'), 'A=1\n');
fs.writeFileSync(path.join(ROOT, 'config/.env.production'), 'A=1\n');

const main = actorOf(null, null);
function ctx(extra = {}) {
  return {
    actor: main, config: structuredClone(DEFAULTS), releaseApproved: false, root: ROOT, toolName: 'Bash', autoAllow: true, allowMode: 'all',
    relToRoot: (abs) => {
      const a = toPosix(abs);
      return a === ROOT ? '' : a.startsWith(`${ROOT}/`) ? a.slice(ROOT.length + 1) : null;
    },
    currentBranch: () => 'feature/x',
    ...extra,
  };
}
const ev = (cmd, extra) => evaluateCommand(cmd, ctx(extra));
const decide = (cmd, extra) => ev(cmd, extra).decision;
const concern = (cmd, extra) => ev(cmd, extra).concerns?.[0];

test('G4-5: bulk_delete carries literal in-project paths', () => {
  const c = concern('rm -rf src/server/routes');
  assert.equal(c.category, 'bulk_delete');
  assert.deepEqual(c.paths, ['src/server/routes']);
  assert.deepEqual(concern('rm -rf src/server/routes lib').paths, ['src/server/routes', 'lib']);
  assert.deepEqual(concern('cd src && rm -rf server').paths, ['src/server']);
  // anything not literal carries no paths
  assert.equal(concern('rm *.log').paths, null);
  assert.equal(concern('rm -rf src/*/old').paths, null);
  assert.equal(concern('rm -rf $X/foo').category !== undefined, true);
  assert.equal(concern('rm -rf ../elsewhere').paths, null);
  assert.equal(concern('rm -rf ~/stuff').paths, null);
});

test('G4-5: root, home and whole-project deletes stay denied', () => {
  for (const cmd of ['rm -rf ~', 'rm -rf /', 'rm -rf .', 'rm -rf *', 'rimraf .']) assert.equal(decide(cmd), 'deny', cmd);
});

test('G4-5: OS temp targets count as artifact targets', () => {
  assert.equal(decide('rm -rf /tmp/build-x'), 'allow');
  assert.equal(decide('rm -rf /var/tmp/a /tmp/b'), 'allow');
  assert.notEqual(decide('rm -rf /tmp/../etc/x'), 'allow');
  assert.deepEqual(concern('rm -rf /tmp/a src/server/routes').paths, ['src/server/routes']);
});

test('G4-5: rimraf, del-cli and trash-cli take the rm removal path', () => {
  assert.equal(decide('rimraf dist'), 'allow');
  // A one-shot runner of a package the project does not have asks (runner_exec); with rimraf as a dependency it takes the rm path.
  assert.equal(decide('npx rimraf node_modules'), 'ask');
  const c = concern('rimraf src/server/routes');
  assert.equal(c.category, 'removal');
  assert.deepEqual(c.paths, ['src/server/routes']);
  assert.equal(concern('del-cli lib').category, 'removal');
  assert.equal(concern('trash-cli lib').category, 'removal');
  assert.equal(decide('rimraf ~'), 'deny');
  const impl = actorOf('ai-eos:backend-engineer', 'b1');
  assert.equal(decide('rimraf lib', { actor: impl }), 'deny');
});

test('G4-5: git_discard carries literal pathspecs, only those', () => {
  assert.deepEqual(concern('git restore src/a.js').paths, ['src/a.js']);
  assert.equal(concern('git restore src/a.js').category, 'git_discard');
  assert.deepEqual(concern('git restore --source=HEAD~1 src/a.js lib/b.js').paths, ['src/a.js', 'lib/b.js']);
  assert.deepEqual(concern('git checkout -- src/a.js').paths, ['src/a.js']);
  assert.deepEqual(concern('git checkout HEAD -- src/a.js').paths, ['src/a.js']);
  for (const cmd of ['git restore .', 'git restore "src/*.js"', 'git checkout .', 'git checkout -- .', 'git restore -p src/a.js',
    'git -C other restore a.js', 'git restore --pathspec-from-file=x', 'git restore ../x', 'git checkout -f', 'git reset --hard', 'git clean -fd', 'git stash drop']) {
    const r = ev(cmd);
    assert.equal(r.decision, 'ask', cmd);
    assert.equal(r.concerns[0].category, 'git_discard', cmd);
    assert.equal(r.concerns[0].paths, null, cmd);
  }
  assert.equal(decide('git checkout -b feat'), 'allow');
  assert.equal(decide('git checkout main'), 'allow');
  assert.equal(decide('git restore --staged src/a.js'), 'allow');
});

test('G4-5: git branch -d is its own category; force, protected, current and patterns stay git_branch_delete', () => {
  const c = concern('git branch -d merged-feature');
  assert.equal(c.category, 'git_branch_delete_merged');
  assert.deepEqual(c.branches, ['merged-feature']);
  assert.equal(concern('git branch --delete a b').category, 'git_branch_delete_merged');
  for (const cmd of ['git branch -D x', 'git branch -d -f x', 'git branch -d main', 'git branch -d feature/x', 'git branch -d "feat/*"', 'git branch -dr origin/x', 'git branch -d']) {
    assert.equal(concern(cmd).category, 'git_branch_delete', cmd);
  }
  assert.equal(concern('git branch -d x', { currentBranch: () => undefined }).category, 'git_branch_delete');
  // legacy: without a workspace a plain -d was never asked about
  assert.equal(decide('git branch -d x', { autoAllow: false, allowMode: 'engine' }), null);
});

test('G4-6: recursive search with an explicit non-secret subdirectory is allowed when .env exists', () => {
  const sc = { secretFilesPresent: true };
  for (const cmd of ['grep -r foo src/', 'grep -rn foo src lib', 'grep -r -e foo src', 'rg --hidden foo src', 'rg -uu foo lib', 'grep -r foo . --exclude=.env*', 'grep -r foo . --exclude-from=.gitignore',
    'rg foo -g "!.env*" .']) {
    assert.notEqual(decide(cmd, sc), 'ask', cmd);
  }
  for (const cmd of ['grep -r foo .', 'grep -r foo', 'rg --hidden foo', 'rg --no-ignore foo .', 'grep -r foo ./', 'grep -r foo config', 'grep -r foo ..']) {
    assert.equal(ev(cmd, sc).concerns[0].category, 'secrets', cmd);
  }
  assert.equal(decide('grep -r foo .', {}), 'allow');
});

test('G4-7: template env files are not secrets; real ones stay hard', () => {
  for (const cmd of ['cat .env.example', 'cp .env.example .env.local', 'node -e "require(\'fs\').readFileSync(\'.env.example\')"', 'cat .env.sample', 'cat .env.dist']) {
    assert.notEqual(decide(cmd), 'deny', cmd);
  }
  for (const cmd of ['cat .env', 'cat .env.local', 'cat .env.production', 'node -e "require(\'fs\').readFileSync(\'.env\')"', 'node -e "fs.readFileSync(\'.env.local\')"',
    'node -e "fs.readFileSync(\'.netrc\')"', 'node -e "fs.readFileSync(\'.pgpass\')"', 'node -e "fs.readFileSync(\'server.pem\')"', 'cat ~/.netrc', 'cat id_rsa']) {
    assert.equal(decide(cmd), 'deny', cmd);
  }
  assert.equal(concern('echo x > .env').category, 'secret');
});

test('G4-8: deploy classifier', () => {
  const prod = (cmd) => ev(cmd).decision === 'deny';
  assert.equal(prod('rsync -a dist/ ./live/'), false);
  assert.equal(prod('rsync -a C:/src/ D:/live/'), false);
  assert.equal(prod('scp a.txt b.txt'), false);
  assert.equal(prod('rsync dist/ me@prod:/srv'), true);
  assert.equal(prod('rsync -a dist/ prod.example.com:/srv'), true);
  assert.equal(prod('scp build.tgz deploy@production-1:/opt'), true);
  assert.equal(prod('npm run release-notes'), false);
  assert.equal(prod('npm run docs:publish'), false);
  assert.equal(prod('npm run build:deploy'), false);
  assert.equal(prod('release-notes --since v1'), false);
  assert.equal(prod('npm run deploy'), true);
  assert.equal(prod('npm run deploy:prod'), true);
  assert.equal(concern('npm run deploy:staging').category, 'deploy');
  assert.equal(prod('npm run release'), true);
  assert.equal(prod('make deploy'), true);
  assert.equal(prod('vercel --prod'), true);
  assert.equal(prod('deploy.sh'), true);
  assert.equal(prod('deploy'), true);
});

test('G4-11: dependency and database matchers', () => {
  for (const cmd of ['go mod tidy', 'go install ./cmd/x', 'cargo install ripgrep', 'uv lock', 'poetry lock', 'go mod edit -go=1.22', 'rails db:test:prepare', 'rails db:migrate:status',
    'rake db:version', 'RAILS_ENV=test rails db:migrate', 'sqlite3 local.db .tables']) {
    assert.equal(decide(cmd, { plannedChange: () => false }), 'allow', cmd);
  }
  for (const cmd of ['go get example.com/x', 'go mod edit -require=example.com/x@v1', 'uv lock --upgrade', 'npm update', 'npm audit fix']) {
    assert.equal(ev(cmd).decision, 'ask', cmd);
    assert.match(ev(cmd).concerns[0].category, /^p2:/, cmd);
  }
  assert.equal(concern('npm update').category, 'p2:dependency_update');
  assert.equal(concern('npm audit fix').category, 'p2:dependency_update');
  assert.equal(concern('rails db:migrate').category, 'p2:migration');
  assert.equal(concern('rails db:setup').category, 'p2:migration');
  assert.equal(decide('RAILS_ENV=production rails db:migrate'), 'deny');
});

test('G4-13: docker compose config is denied only with secret files present and interpolation on', () => {
  assert.equal(decide('docker compose config'), 'allow');
  assert.equal(decide('docker compose config', { secretFilesPresent: true }), 'deny');
  assert.notEqual(decide('docker compose config --no-interpolate', { secretFilesPresent: true }), 'deny');
  for (const cmd of ['kubectl get secret x -o yaml', 'gh auth token', 'vault read secret/x', 'op read op://a/b', 'pass show x', 'aws secretsmanager get-secret-value --secret-id x']) {
    assert.equal(decide(cmd), 'deny', cmd);
  }
});

test('G4-14: hasShortFlag stops at value options and after --', () => {
  const cases = [
    [['-fu'], 'f', true], [['-m', 'msg -n'], 'n', false], [['-mnew'], 'n', false], [['-am', 'fix-n'], 'n', false], [['-an'], 'n', true],
    [['-n'], 'n', true], [['-m', 'x', '-n'], 'n', true], [['--', '-n'], 'n', false], [['--no-verify'], 'n', false], [['-Cn'], 'n', false],
    [['-nm', 'x'], 'n', true],
  ];
  for (const [args, letter, want] of cases) assert.equal(hasShortFlag(args, letter), want, `${args.join(' ')} / ${letter}`);
  assert.equal(hasShortFlag(['-xn'], 'n', 'an'), false);
  assert.equal(hasShortFlag(['-an'], 'n', 'an'), true);
});

test('G4-14: git_no_verify matches -n, clusters of commit flags and --no-verify only', () => {
  const flagged = (cmd) => ev(cmd).concerns?.[0]?.category === 'git_no_verify';
  for (const cmd of ['git commit -n', 'git commit -an', 'git commit --no-verify', 'git commit -m x -n', 'git commit -nm x', 'git commit -qn -m x']) assert.equal(flagged(cmd), true, cmd);
  for (const cmd of ['git commit -m"msg -n"', 'git commit -mnew', 'git commit -am fix-n', 'git commit -m "skip --no-verify"x', 'git commit -m x', 'git commit -F notes-n.txt', 'git commit -am "bump -n"']) assert.equal(flagged(cmd), false, cmd);
  assert.equal(ev('git push -fu origin feature/x').concerns[0].reason.includes('force'), true);
  assert.equal(ev('git push -fu origin main').decision, 'deny');
});
