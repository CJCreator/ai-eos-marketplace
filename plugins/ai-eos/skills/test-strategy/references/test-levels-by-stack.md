# Test levels by stack

| Stack | Unit | Integration / contract | E2E | Accessibility |
|---|---|---|---|---|
| Node.js | node:test, Jest, Vitest, Mocha | supertest or real `http` server on port 0 | Playwright, Cypress | axe via Playwright |
| React | Testing Library + Vitest/Jest | MSW-mocked API tests | Playwright | `getByRole`, jest-axe |
| React Native | Jest + RN Testing Library | API mocks | Detox, Maestro | accessibilityLabel/role assertions |
| Python | pytest / unittest | FastAPI TestClient, Flask test client, Django TestCase, wsgiref | Playwright (python) | — |
| Java | JUnit 5, Mockito | Spring Boot Test, Testcontainers | Selenium/Playwright | — |
| C# / .NET | xUnit/NUnit/MSTest | WebApplicationFactory, Testcontainers | Playwright .NET | — |
| Go | `testing`, table tests | `httptest`, Testcontainers | — | — |
| PHP | PHPUnit, Pest | Laravel HTTP tests, Symfony WebTestCase | Dusk, Panther | — |
| Flutter | `flutter_test` | widget tests | `integration_test` | Semantics assertions |
| Embedded C/C++ | Unity, CppUTest, GoogleTest on host | HAL mocks, simulators (QEMU/Renode) | hardware-in-the-loop (manual) | — |

## Choosing the level

- Can the behavior be observed by calling a function? → unit.
- Does it depend on routing, serialization, DB queries or auth middleware? → integration.
- Does it only matter across pages/services as a user journey? → E2E, sparingly.

## Regression

A regression test reproduces the reported failure first (it fails on the old code), then passes after the fix.
Name it after the defect or requirement (`test_bulk_discount_at_threshold_REQ_001`).

## Scoped commands (`scoped_command`, `{files}` = the task's test files)

| Runner | `scoped_command` | Notes |
|---|---|---|
| node:test | `node --test {files}` | |
| Vitest | `npx vitest run {files}` | |
| Jest | `npx jest {files}` | Pass test files, not source files (`--findRelatedTests` would widen the run) |
| Mocha | `npx mocha {files}` | |
| pytest | `python -m pytest {files}` | Test files or `file::test` node IDs |
| PHPUnit | `vendor/bin/phpunit {files}` | Versions before 10 take a single path: leave the check unscoped there |
| Flutter | `flutter test {files}` | |
| Go, Java (Maven/Gradle), .NET, compiled C/C++ | none | Selection is by package, class or filter, not by file: declare `paths` only |
