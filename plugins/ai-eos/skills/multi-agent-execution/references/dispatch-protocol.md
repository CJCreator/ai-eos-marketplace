# Dispatch protocol

`aieos` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

## Loop

```text
repeat:
  aieos state get                     # stop if AWAITING_APPROVAL or BLOCKED
  aieos tasks ready --json            # -> dispatchable[] (free parallel slots already applied)
  if dispatchable is empty:
      if all tasks VERIFIED: break
      if tasks IN_PROGRESS: wait for agent notifications; continue
      else: report blocked tasks and stop
  for T in dispatchable:
      aieos lock acquire T            # fails on overlap, missing approval, unverified deps
      packet[T] = aieos task packet T
  ONE message: Agent(subagent_type="ai-eos:<agent>", description="T: title", model=models[T].model, prompt=packet[T]) for each T
  on each completion:
      aieos task show T               # REPORTED | BLOCKED | FAILED | IN_PROGRESS (report_invalid)
      review the report and the diff now
  when aieos lock list is empty (whole wave finished):
      for each REPORTED T: aieos check run <each validation CHK>; aieos task done T
      BLOCKED   -> read blockers; resolve with the developer or re-plan
      FAILED    -> re-dispatch once with its blockers/output (lock release + lock acquire), else BLOCKED
      invalid   -> aieos lock release T; aieos lock acquire T; re-dispatch once with the error; else BLOCKED
      check FAIL -> failure-recovery skill
```

Verification waits for the whole wave because checks run against the working tree. Running them while another
agent is still editing produces failures caused by half-finished work, and evidence that is stale immediately.

## Reviewing a reported task

1. `git diff -- <files_owned>` (or `git status` + read new files). Compare with `files_created`/`files_modified`.
2. Read the changed code. Confirm each acceptance criterion is addressed.
3. Confirm tests exist for the criteria and that `tests_executed` matches tests that exist.
4. Run validation checks through `aieos check run` (after the wave). Never treat the agent's own test claims as evidence.

## Correction dispatch

When a check fails for a reported task: `aieos lock acquire <TASK>` (the task is lockable again), render the packet,
and append a **Correction** section with the failing check, the evidence ID, the failure excerpt from
`engineering/.ai-eos/evidence/logs/<EV>.log`, and the root-cause note from `aieos recovery note`. Dispatch the
**same agent type**.

## Parallelism

`tasks ready` enforces dependencies, ownership overlap within a wave, and `max_parallel_agents` minus running locks.
Launch the dispatchable set together in one message so the agents run concurrently. Never dispatch a task that is not
in the list.
