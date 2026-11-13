// Evidence-based technology discovery. Reads real manifests and proposes candidate
// checks; it never forces a stack. Analysts confirm or reject every finding.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { toPosix } from './paths.mjs';

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', 'vendor', 'target', '__pycache__',
  '.venv', 'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache', '.gradle', 'bin', 'obj', '.dart_tool', '.idea',
  '.vscode', 'engineering', 'Pods', '.expo', '.pio',
]);
const MAX_DEPTH = 5;
const MAX_FILES = 25000;

function walk(root) {
  const files = [];
  const visit = (dir, depth) => {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name), depth + 1);
      } else if (e.isFile()) {
        files.push(toPosix(path.relative(root, path.join(dir, e.name))));
      }
    }
  };
  visit(root, 0);
  return files;
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

const base = (f) => f.split('/').pop();
const dirOf = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
const slug = (s) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16);
const inDir = (dir, cmd) => (dir ? `cd "${dir}" && ${cmd}` : cmd);
// A candidate check covers the code under its directory (the whole tree at the root).
const pathsFor = (dir) => (dir ? [`${dir}/**`] : ['**']);
// Which files a test check runs (test_glob), and the scoped command that runs only given test files ({files}).
const NODE_TEST_GLOB = ['**/*.test.{js,mjs,cjs,jsx,ts,tsx}', '**/*.spec.{js,mjs,cjs,jsx,ts,tsx}', '**/__tests__/**'];
const NODE_SCOPED = { vitest: 'npx vitest run {files}', jest: 'npx jest --runTestsByPath {files}', 'node:test': 'node --test {files}' };
const PY_TEST_GLOB = ['**/test_*.py', '**/*_test.py'];
const GO_TEST_GLOB = ['**/*_test.go'];
const RUST_TEST_GLOB = ['**/tests/**/*.rs'];
const DOTNET_TEST_GLOB = ['**/*Tests.cs', '**/*Test.cs', '**/*.Tests/**/*.cs'];

let pythonCmd;
function python() {
  if (pythonCmd !== undefined) return pythonCmd;
  for (const candidate of ['python3', 'python']) {
    const r = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (r.status === 0 && /Python 3/.test(`${r.stdout}${r.stderr}`)) return (pythonCmd = candidate);
  }
  return (pythonCmd = 'python3');
}

export function detect(root) {
  const files = walk(root);
  const lower = new Set(files.map((f) => f.toLowerCase()));
  const stacks = [];
  const frameworks = new Set();
  const testFrameworks = new Set();
  const packageManagers = new Set();
  const checks = [];
  const entryPoints = new Set();
  const notes = [];
  const addStack = (name, evidence, extra = {}) => stacks.push({ name, evidence, ...extra });
  // extra: test_glob and scoped_command where the stack has them (see the constants above).
  const addCheck = (stack, dir, category, command, source, extra = {}) => {
    const id = `CHK-${slug(stack)}${dir ? `-${slug(dir)}` : ''}-${slug(category)}`.slice(0, 44);
    if (!checks.some((c) => c.check_id === id)) {
      checks.push({ check_id: id, name: `${stack}${dir ? ` (${dir})` : ''} ${category}`, command, category, source, paths: pathsFor(dir), ...extra });
    }
  };

  // Languages by extension
  const languages = {};
  const LANG = {
    '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript', '.ts': 'TypeScript',
    '.tsx': 'TypeScript', '.py': 'Python', '.java': 'Java', '.kt': 'Kotlin', '.cs': 'C#', '.go': 'Go', '.php': 'PHP',
    '.dart': 'Dart', '.c': 'C', '.h': 'C/C++ header', '.cpp': 'C++', '.cc': 'C++', '.hpp': 'C++', '.rs': 'Rust',
    '.rb': 'Ruby', '.swift': 'Swift', '.ino': 'Arduino C++', '.vue': 'Vue', '.svelte': 'Svelte',
  };
  for (const f of files) {
    const lang = LANG[path.extname(f).toLowerCase()];
    if (lang) languages[lang] = (languages[lang] || 0) + 1;
  }

  // Node.js / JavaScript / TypeScript / React / React Native
  for (const pkgFile of files.filter((f) => base(f) === 'package.json')) {
    const pkg = readJsonSafe(path.join(root, pkgFile));
    if (!pkg) continue;
    const dir = dirOf(pkgFile);
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) };
    const has = (d) => Object.prototype.hasOwnProperty.call(deps, d);
    const scripts = pkg.scripts || {};
    const local = (name) => lower.has((dir ? `${dir}/${name}` : name).toLowerCase());
    let pm = 'npm';
    if (local('pnpm-lock.yaml')) pm = 'pnpm';
    else if (local('yarn.lock')) pm = 'yarn';
    else if (local('bun.lockb') || local('bun.lock')) pm = 'bun';
    packageManagers.add(pm);
    const ts = has('typescript') || local('tsconfig.json');
    addStack(ts ? 'TypeScript / Node.js' : 'JavaScript / Node.js', [pkgFile], { dir: dir || '.', package_manager: pm, engines: pkg.engines || null });
    for (const [dep, label] of [
      ['react', 'React'], ['next', 'Next.js'], ['vue', 'Vue'], ['@angular/core', 'Angular'], ['svelte', 'Svelte'],
      ['express', 'Express'], ['fastify', 'Fastify'], ['@nestjs/core', 'NestJS'], ['koa', 'Koa'], ['hono', 'Hono'],
      ['react-native', 'React Native'], ['expo', 'Expo'], ['electron', 'Electron'], ['prisma', 'Prisma'],
      ['@prisma/client', 'Prisma'], ['typeorm', 'TypeORM'], ['sequelize', 'Sequelize'], ['mongoose', 'Mongoose'],
    ]) {
      if (has(dep)) frameworks.add(label);
    }
    for (const [dep, label] of [
      ['jest', 'Jest'], ['vitest', 'Vitest'], ['mocha', 'Mocha'], ['@playwright/test', 'Playwright'],
      ['cypress', 'Cypress'], ['ava', 'AVA'], ['@testing-library/react', 'Testing Library'],
    ]) {
      if (has(dep)) testFrameworks.add(label);
    }
    if (Object.values(scripts).some((s) => /node\s+(--test|--experimental-test)/.test(String(s)))) testFrameworks.add('node:test');
    // The runner a scoped command can call directly. Only a package at the root gets one: its file paths are root relative.
    const usesNodeTest = Object.values(scripts).some((s) => /node\s+(--test|--experimental-test)/.test(String(s)));
    const runner = has('vitest') ? 'vitest' : has('jest') ? 'jest' : usesNodeTest ? 'node:test' : null;
    const run = (script) => (script === 'test' ? `${pm} test` : `${pm} run ${script}`);
    const SCRIPT_CATEGORY = [
      [/^build$/, 'build'], [/^lint$/, 'lint'], [/^(typecheck|type-check|check-types|tsc|types)$/, 'typecheck'],
      [/^(test|test:unit|unit)$/, 'unit'], [/^(test:integration|integration)$/, 'integration'],
      [/^(test:e2e|e2e)$/, 'e2e'], [/^(format:check|prettier:check)$/, 'lint'],
    ];
    for (const name of Object.keys(scripts)) {
      if (name === 'test' && /no test specified/.test(String(scripts[name]))) {
        notes.push(`${pkgFile}: "test" script is the npm placeholder (no tests)`);
        continue;
      }
      const match = SCRIPT_CATEGORY.find(([re]) => re.test(name));
      if (match) {
        const extra = match[1] === 'unit' ? { test_glob: NODE_TEST_GLOB, ...(runner && !dir ? { scoped_command: NODE_SCOPED[runner] } : {}) } : {};
        addCheck('NODE', dir, match[1], inDir(dir, run(name)), `${pkgFile} scripts.${name}`, extra);
      }
    }
    if (ts && !Object.keys(scripts).some((n) => /^(typecheck|type-check|check-types|tsc|types)$/.test(n)) && has('typescript')) {
      addCheck('NODE', dir, 'typecheck', inDir(dir, 'npx --no-install tsc --noEmit'), `${dir || '.'}/tsconfig.json`);
    }
    if (pkg.main) entryPoints.add(`${dir ? `${dir}/` : ''}${pkg.main} (package.json main)`);
    if (scripts.start) entryPoints.add(`${pkgFile} scripts.start: ${scripts.start}`);
    if (pkg.bin) entryPoints.add(`${pkgFile} bin`);
  }

  // Python
  const pyManifests = files.filter((f) => ['pyproject.toml', 'setup.py', 'setup.cfg', 'Pipfile', 'tox.ini'].includes(base(f)) || /^requirements.*\.txt$/.test(base(f)));
  const pyFiles = files.filter((f) => f.endsWith('.py'));
  if (pyManifests.length || pyFiles.length) {
    const manifestText = pyManifests.map((f) => readTextSafe(path.join(root, f))).join('\n').toLowerCase();
    addStack('Python', pyManifests.length ? pyManifests : pyFiles.slice(0, 3));
    for (const [needle, label] of [['django', 'Django'], ['flask', 'Flask'], ['fastapi', 'FastAPI'], ['sqlalchemy', 'SQLAlchemy'], ['celery', 'Celery']]) {
      if (manifestText.includes(needle)) frameworks.add(label);
    }
    if (files.some((f) => base(f) === 'manage.py')) frameworks.add('Django');
    const py = python();
    const hasPytest = manifestText.includes('pytest') || files.some((f) => ['conftest.py', 'pytest.ini'].includes(base(f)));
    const testFiles = pyFiles.filter((f) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f));
    if (hasPytest) {
      testFrameworks.add('pytest');
      addCheck('PY', '', 'unit', `${py} -m pytest -q`, 'pytest configuration', { test_glob: PY_TEST_GLOB, scoped_command: `${py} -m pytest -q {files}` });
    } else if (testFiles.length) {
      const usesUnittest = testFiles.some((f) => /import unittest|from unittest/.test(readTextSafe(path.join(root, f))));
      if (usesUnittest) {
        testFrameworks.add('unittest');
        const testDir = dirOf(testFiles[0]);
        addCheck('PY', '', 'unit', `${py} -m unittest discover -s ${testDir || '.'} -t . -v`, testFiles[0], { test_glob: PY_TEST_GLOB });
      }
    }
    if (manifestText.includes('ruff')) addCheck('PY', '', 'lint', `${py} -m ruff check .`, 'ruff in manifests');
    else if (manifestText.includes('flake8')) addCheck('PY', '', 'lint', `${py} -m flake8`, 'flake8 in manifests');
    if (manifestText.includes('mypy')) addCheck('PY', '', 'typecheck', `${py} -m mypy .`, 'mypy in manifests');
    addCheck('PY', '', 'build', `${py} -m compileall -q -x "(\\.venv|venv|node_modules)" .`, 'byte-compilation (syntax) check');
    for (const ep of ['manage.py', 'app.py', 'main.py', 'wsgi.py', 'asgi.py', '__main__.py']) {
      for (const f of files.filter((x) => base(x) === ep)) entryPoints.add(f);
    }
  }

  // Java / Kotlin
  for (const f of files.filter((x) => base(x) === 'pom.xml')) {
    const dir = dirOf(f);
    addStack('Java (Maven)', [f]);
    if (/spring-boot/.test(readTextSafe(path.join(root, f)))) frameworks.add('Spring Boot');
    addCheck('MAVEN', dir, 'build', inDir(dir, 'mvn -B -q -DskipTests package'), f);
    addCheck('MAVEN', dir, 'unit', inDir(dir, 'mvn -B -q test'), f);
    testFrameworks.add('JUnit (via Maven Surefire)');
  }
  for (const f of files.filter((x) => /^build\.gradle(\.kts)?$/.test(base(x)))) {
    const dir = dirOf(f);
    const wrapper = lower.has((dir ? `${dir}/gradlew` : 'gradlew').toLowerCase());
    const gradle = wrapper ? './gradlew' : 'gradle';
    addStack('JVM (Gradle)', [f]);
    if (/spring/.test(readTextSafe(path.join(root, f)))) frameworks.add('Spring');
    if (/com\.android/.test(readTextSafe(path.join(root, f)))) frameworks.add('Android');
    addCheck('GRADLE', dir, 'build', inDir(dir, `${gradle} assemble`), f);
    addCheck('GRADLE', dir, 'unit', inDir(dir, `${gradle} test`), f);
  }

  // C# / .NET
  const dotnet = files.filter((f) => /\.(csproj|sln|fsproj)$/.test(f));
  if (dotnet.length) {
    addStack('C# / .NET', dotnet.slice(0, 5));
    const text = dotnet.map((f) => readTextSafe(path.join(root, f))).join('\n');
    if (/Microsoft\.AspNetCore|Sdk="Microsoft\.NET\.Sdk\.Web"/.test(text)) frameworks.add('ASP.NET Core');
    if (/xunit/i.test(text)) testFrameworks.add('xUnit');
    if (/nunit/i.test(text)) testFrameworks.add('NUnit');
    if (/MSTest/i.test(text)) testFrameworks.add('MSTest');
    addCheck('DOTNET', '', 'build', 'dotnet build --nologo', dotnet[0]);
    addCheck('DOTNET', '', 'unit', 'dotnet test --nologo', dotnet[0], { test_glob: DOTNET_TEST_GLOB });
    for (const f of files.filter((x) => base(x) === 'Program.cs')) entryPoints.add(f);
  }

  // Go
  for (const f of files.filter((x) => base(x) === 'go.mod')) {
    const dir = dirOf(f);
    addStack('Go', [f]);
    addCheck('GO', dir, 'build', inDir(dir, 'go build ./...'), f);
    addCheck('GO', dir, 'lint', inDir(dir, 'go vet ./...'), f);
    // No scoped_command: runCheck substitutes {files} only, and `go test` takes package-level arguments, so a scoped Go
    // run would not match the files it is given. Go runs the full command.
    addCheck('GO', dir, 'unit', inDir(dir, 'go test ./...'), f, { test_glob: GO_TEST_GLOB });
    testFrameworks.add('go test');
    for (const m of files.filter((x) => base(x) === 'main.go')) entryPoints.add(m);
  }

  // PHP
  for (const f of files.filter((x) => base(x) === 'composer.json')) {
    const dir = dirOf(f);
    const composer = readJsonSafe(path.join(root, f)) || {};
    const deps = { ...(composer.require || {}), ...(composer['require-dev'] || {}) };
    addStack('PHP', [f]);
    if (deps['laravel/framework']) frameworks.add('Laravel');
    if (Object.keys(deps).some((d) => d.startsWith('symfony/'))) frameworks.add('Symfony');
    if (deps['phpunit/phpunit']) {
      testFrameworks.add('PHPUnit');
      addCheck('PHP', dir, 'unit', inDir(dir, 'vendor/bin/phpunit'), f);
    }
    if (deps['phpstan/phpstan']) addCheck('PHP', dir, 'typecheck', inDir(dir, 'vendor/bin/phpstan analyse'), f);
  }

  // Flutter / Dart
  for (const f of files.filter((x) => base(x) === 'pubspec.yaml')) {
    const dir = dirOf(f);
    const text = readTextSafe(path.join(root, f));
    const isFlutter = /\bflutter:/.test(text);
    addStack(isFlutter ? 'Flutter' : 'Dart', [f]);
    addCheck(isFlutter ? 'FLUTTER' : 'DART', dir, 'lint', inDir(dir, isFlutter ? 'flutter analyze' : 'dart analyze'), f);
    addCheck(isFlutter ? 'FLUTTER' : 'DART', dir, 'unit', inDir(dir, isFlutter ? 'flutter test' : 'dart test'), f);
    for (const m of files.filter((x) => x.endsWith('lib/main.dart'))) entryPoints.add(m);
  }

  // Embedded / C / C++
  const cmake = files.filter((f) => base(f) === 'CMakeLists.txt');
  const pio = files.filter((f) => base(f) === 'platformio.ini');
  const embeddedHints = files.filter((f) => /\.(ld|ino)$/.test(f) || /(^|\/)(prj\.conf|west\.yml|FreeRTOSConfig\.h|sdkconfig)$/.test(f));
  if (pio.length) {
    addStack('Embedded C/C++ (PlatformIO)', pio);
    addCheck('PIO', '', 'build', 'pio run', pio[0]);
    addCheck('PIO', '', 'unit', 'pio test', pio[0]);
  }
  if (cmake.length) {
    const rootCmake = cmake.find((f) => !f.includes('/')) || cmake[0];
    const text = readTextSafe(path.join(root, rootCmake));
    addStack(embeddedHints.length ? 'Embedded C/C++ (CMake)' : 'C/C++ (CMake)', [rootCmake, ...embeddedHints.slice(0, 3)]);
    addCheck('CMAKE', '', 'build', 'cmake -S . -B build && cmake --build build', rootCmake);
    if (/enable_testing|add_test|gtest|GTest|Catch2|Unity/.test(text)) {
      testFrameworks.add('CTest');
      addCheck('CMAKE', '', 'unit', 'ctest --test-dir build --output-on-failure', rootCmake);
    }
  } else if (embeddedHints.length && !pio.length) {
    addStack('Embedded C/C++', embeddedHints.slice(0, 5));
    notes.push('Embedded sources detected without CMake/PlatformIO; build checks must be defined manually');
  }
  for (const f of files.filter((x) => base(x) === 'Cargo.toml')) {
    const dir = dirOf(f);
    addStack('Rust', [f]);
    addCheck('RUST', dir, 'build', inDir(dir, 'cargo build'), f);
    addCheck('RUST', dir, 'lint', inDir(dir, 'cargo clippy -- -D warnings'), f);
    addCheck('RUST', dir, 'unit', inDir(dir, 'cargo test'), f, { test_glob: RUST_TEST_GLOB });
  }
  for (const f of files.filter((x) => base(x) === 'Gemfile')) {
    addStack('Ruby', [f]);
    if (/rails/.test(readTextSafe(path.join(root, f)))) frameworks.add('Rails');
  }

  // Makefile targets (any stack)
  for (const f of files.filter((x) => base(x) === 'Makefile' && !x.includes('/'))) {
    const targets = [...readTextSafe(path.join(root, f)).matchAll(/^([A-Za-z0-9_-]+):/gm)].map((m) => m[1]);
    for (const [target, category] of [['build', 'build'], ['lint', 'lint'], ['test', 'unit'], ['check', 'lint'], ['typecheck', 'typecheck']]) {
      if (targets.includes(target)) addCheck('MAKE', '', category, `make ${target}`, `Makefile target ${target}`);
    }
  }

  const ci = files.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/.test(f) || ['.gitlab-ci.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', '.circleci/config.yml'].includes(f));
  const containers = files.filter((f) => /^Dockerfile|docker-compose.*\.ya?ml$|^compose\.ya?ml$/.test(base(f)));
  for (const f of files.filter((x) => base(x) === 'index.html' && !x.includes('node_modules'))) entryPoints.add(f);

  return {
    root: toPosix(root),
    scanned_files: files.length,
    truncated: files.length >= MAX_FILES,
    languages,
    stacks,
    frameworks: [...frameworks],
    test_frameworks: [...testFrameworks],
    package_managers: [...packageManagers],
    candidate_checks: checks,
    ci,
    containers,
    entry_points: [...entryPoints].slice(0, 30),
    notes,
  };
}

export function renderDetect(d) {
  const lines = [
    `Detected by \`aieos detect\` (${d.scanned_files} files scanned${d.truncated ? ', truncated' : ''}). Confirm each item by reading the code.`,
    '',
    `- Languages: ${Object.entries(d.languages).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} (${v})`).join(', ') || '—'}`,
    `- Stacks: ${d.stacks.map((s) => `${s.name} [${s.evidence.slice(0, 2).join(', ')}]`).join('; ') || '—'}`,
    `- Frameworks: ${d.frameworks.join(', ') || '—'}`,
    `- Test frameworks: ${d.test_frameworks.join(', ') || '—'}`,
    `- Package managers: ${d.package_managers.join(', ') || '—'}`,
    `- CI: ${d.ci.join(', ') || '—'} · Containers: ${d.containers.join(', ') || '—'}`,
    `- Entry points: ${d.entry_points.join('; ') || '—'}`,
    '',
    'Candidate checks (not yet registered):',
    '',
    '| Check | Category | Command | Source |',
    '|---|---|---|---|',
    ...d.candidate_checks.map((c) => `| ${c.check_id} | ${c.category} | \`${c.command.replace(/\|/g, '\\|')}\` | ${c.source} |`),
  ];
  if (d.notes.length) lines.push('', 'Notes:', ...d.notes.map((n) => `- ${n}`));
  return lines.join('\n');
}
