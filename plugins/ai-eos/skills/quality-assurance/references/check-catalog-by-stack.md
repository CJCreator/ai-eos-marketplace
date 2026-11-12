# Check catalog by stack

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Register project-wide checks with `aieos check add <ID> --name <n> --command <cmd> --category <c> --mandatory`.
Prefer the project's own scripts. Commands run from the project root in a POSIX shell (Git Bash on Windows).

| Category | Node.js / TS | Python | Java | .NET | Go | PHP | Flutter | Embedded C/C++ |
|---|---|---|---|---|---|---|---|---|
| build | `npm run build` | `python -m compileall -q .` | `mvn -B -q -DskipTests package` | `dotnet build --nologo` | `go build ./...` | — (N/A unless assets build) | `flutter build <target>` | `cmake -S . -B build && cmake --build build` / `pio run` |
| lint | `npm run lint` | `python -m ruff check .` | `mvn -B checkstyle:check` | `dotnet format --verify-no-changes` | `go vet ./...` | `vendor/bin/phpcs` | `flutter analyze` | `clang-tidy` (if configured) |
| typecheck | `npx --no-install tsc --noEmit` | `python -m mypy .` | (compiler: N/A) | (compiler: N/A) | (compiler: N/A) | `vendor/bin/phpstan analyse` | (analyzer) | (compiler: N/A) |
| unit | `npm test` | `python -m pytest -q` / `python -m unittest discover` | `mvn -B -q test` | `dotnet test --nologo` | `go test ./...` | `vendor/bin/phpunit` | `flutter test` | `ctest --test-dir build` / `pio test` |
| security | `aieos scan secrets --fail-on-findings` (all stacks) | | | | | | | |
| dependency | `npm audit --omit=dev --audit-level=high` | `pip-audit` | `mvn dependency-check:check` | `dotnet list package --vulnerable` | `govulncheck ./...` | `composer audit` | `dart pub outdated` (info) | — |

## Waiver guidance (mandatory categories)

The model cannot record `NOT APPLICABLE` for a mandatory category; the developer types `/ai-eos:decide waive <category> <reason>`.
Suggest these reasons when you park the question:

| Situation | Suggested waiver |
|---|---|
| Plain JavaScript with no type checker | typecheck NOT APPLICABLE: "plain JavaScript; no TS/JSDoc checking configured" |
| Compiled language where the compiler is the type checker | typecheck NOT APPLICABLE: "covered by the build (compiler type checks)" |
| Interpreted service with no build step | build: prefer registering a syntax check (`compileall`) over a waiver |
| Accessibility for a backend-only change | accessibility NOT APPLICABLE: "no UI changes in scope" |

Dependency audits need network access; if unavailable, record `BLOCKED` with the reason, never PASS.
