# Failure taxonomy

| Category | Typical signals | First questions |
|---|---|---|
| build | compile errors, missing modules, bundler errors | Wrong import path? Missing export? Generated code stale? |
| test | assertion failures, unexpected status codes | Is the code wrong or the test's expectation outdated *by an approved requirement change*? |
| lint | style/static-analysis violations | Does the change follow the configured rules? Never disable rules to pass. |
| type | type checker errors | Contract mismatch between producer and consumer? |
| security | secret scan hits, audit vulnerabilities | Real secret (rotate!) or placeholder? Vulnerable version reachable? |
| integration | contract mismatch between tasks, conflicting changes | Which task's assumption diverged from the shared interface? |
| environment | command not found, network/DNS, permission denied, missing service | Toolchain installed? Needs credentials or services? Report to the developer. |
| flaky | passes and fails without code changes | Time, order, randomness, shared state, real network? Fix the nondeterminism. |
| other | anything else | Capture the exact error and the smallest reproduction. |

## Root-cause notes

Write them so the next agent can act:

> Root cause: `line_total` applies the bulk discount when `quantity > 10` instead of `>= 10` (inventory/core.py:41),
> so 10 units are not discounted. Correction: change the comparison and add a boundary test for 9/10/11 units.
