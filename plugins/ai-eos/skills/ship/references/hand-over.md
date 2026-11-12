# Hand-over rules (loaded by `ai-eos:ship`)

`AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

**At the deadline** (`AIEOS review clock` says `expired`): start no new review and no new correction; let only what
already runs finish. If a confirmed blocker is still open, or a mandatory check still fails and cannot be fixed in the
time left, park: `AIEOS review clock --park --reason "<what is open>"`, then stop with the hand-over report (what is
done, the open blockers, the minutes used, and `/ai-eos:go` to continue: it starts a fresh window). If nothing blocks the
gate, run it, and put the unfixed majors, the minor findings and any partial reviews in the report. The gate never
passes with an open blocker; the clock only limits what is still attempted.

## Stop and hand over to the developer when

Under a valid autopilot policy, a single item that needs the developer is **parked**, not a stop: the work it blocks
waits in the inbox, everything else continues. Stop only when nothing else can run, or when:

- the workflow becomes `BLOCKED` (attempt limit, after the autopilot `auto_reopen`/`auto_replan` budgets when a policy is
  valid) or an agent reports `blocked` without a verifiable `D-NNN`;
- a confirmed blocker finding is a false positive or needs risk acceptance (`/ai-eos:decide accept F-NNN <reason>`);
- a fix needs files outside every task's ownership (a re-plan: `ai-eos:plan`; approval again, automatic only inside the
  envelope);
- the verify clock expired with a confirmed blocker still open or a mandatory check still failing (park it first);
- the developer declines a permission prompt.

Report what is done, what is left, the parked `D-NNN` items and the exact command to continue (`/ai-eos:decide …`, then
`/ai-eos:go` resumes).
