# Stack signals: where to look

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

`aieos detect` reads these manifests. Confirm by opening code that uses them.

| Stack | Manifests / markers | Entry points | Tests | Typical checks |
|---|---|---|---|---|
| JavaScript / Node.js | `package.json`, lockfile (npm/yarn/pnpm/bun) | `main`, `bin`, `scripts.start`, `server.*`, `index.*` | Jest, Vitest, Mocha, node:test, Playwright, Cypress | `npm run build`, `npm run lint`, `npm test` |
| TypeScript | `tsconfig.json`, `typescript` dep | as above, `src/main.ts`, `src/index.ts` | as above | `tsc --noEmit` or `npm run typecheck` |
| React | `react`, `react-dom` deps; `.jsx/.tsx` | `src/main.*`, `src/index.*`, `app/` (Next.js) | Testing Library, Vitest/Jest, Playwright | build, lint, unit, e2e |
| React Native | `react-native`/`expo` deps, `app.json`, `ios/`, `android/` | `App.tsx`, `index.js` | Jest + RN Testing Library, Detox | lint, unit, typecheck |
| Python | `pyproject.toml`, `requirements*.txt`, `setup.*`, `Pipfile` | `manage.py`, `app.py`, `main.py`, `wsgi/asgi.py`, `__main__.py` | pytest, unittest | `python -m pytest`, `ruff`, `mypy`, `compileall` |
| Java | `pom.xml`, `build.gradle(.kts)`, `gradlew` | `@SpringBootApplication`, `public static void main` | JUnit, TestNG | `mvn verify`, `./gradlew build test` |
| C# / .NET | `*.csproj`, `*.sln`, `Directory.Build.props` | `Program.cs` | xUnit, NUnit, MSTest | `dotnet build`, `dotnet test` |
| Go | `go.mod` | `main.go`, `cmd/*/main.go` | `go test` | `go build ./...`, `go vet ./...`, `go test ./...` |
| PHP | `composer.json` | `public/index.php`, `artisan` (Laravel), `bin/console` (Symfony) | PHPUnit, Pest | `vendor/bin/phpunit`, `phpstan` |
| Flutter / Dart | `pubspec.yaml` | `lib/main.dart` | `flutter_test` | `flutter analyze`, `flutter test` |
| Embedded C/C++ | `CMakeLists.txt`, `platformio.ini`, `Makefile`, `*.ld`, `FreeRTOSConfig.h`, Zephyr `prj.conf` | `main.c`, `app_main` (ESP-IDF), `setup/loop` (Arduino) | Unity, CppUTest, GoogleTest, CTest | `cmake --build`, `ctest`, `pio run`, `pio test` |
| Rust | `Cargo.toml` | `src/main.rs`, `src/bin/*` | `cargo test` | `cargo build`, `cargo clippy`, `cargo test` |

## Embedded specifics

Record the target MCU/board, toolchain, RTOS, HAL/vendor SDK, memory constraints (linker script), and whether
tests run on host or target. Host-runnable unit tests are the only checks AI-EOS can execute locally. Hardware-in-the-
loop steps are documented as manual verification.

## Monorepos

List each package/app with its own manifest, and record which ones the requirements touch. Candidate checks are
generated per package directory.
