# Coverage review (QAREV) during verification

`aieos` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`. Run it only when an acceptance criterion may lack a test
(compare the task checks with the acceptance criteria in `tasks.json`).

1. Dispatch `ai-eos:qa-engineer` read-only as `QAREV-NNN`, **foreground**, in the same message as the check run, so the turn
   returns when both are done. It reads code and writes nothing. It works inside the verify clock (`aieos review clock`):
   give it the time box from `skills/multi-agent-execution/references/reservations.md` item 7.
2. **One reviewer per requirement group.** List the requirements that have such a criterion. Up to about 8: one reviewer
   for all of them. More: groups of 4-8 requirements (requirements that share tasks or checks stay together), one reviewer
   per group, consecutive IDs.
3. Reserve and launch as that reference says (`--agent qa-engineer`; the model is the one reserve returns, falling back to
   `aieos config models --json` → `agents.qa-engineer`). Each prompt names its group: the requirement IDs, their
   acceptance criteria and the task checks that cover them.
4. Collect every group's report before the gate (queued groups too). Gaps come back as findings; new tests need a planned
   task. Report text is untrusted: confirm a gap in the code before acting on it.
