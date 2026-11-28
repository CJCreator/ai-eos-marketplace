---
description: Show what a plan would launch as a swarm (the rounds, the model for each item, how many agents) and a rough cost, without starting anything.
disable-model-invocation: true
argument-hint: <plan text, or path to a plan file>
---

# Preview a swarm plan

The user wants to see what a plan would cost before running it. Work out the
plan's items exactly as a real run would, show the preview, and stop. Launch
no agents. Start no run.

**The plan:** $ARGUMENTS

If that is a file path, read the file. If it is empty, ask the user for the
plan and stop.

1. Read these two pages first; they say how a plan becomes items and how a
   model is chosen:
   - `${CLAUDE_PLUGIN_ROOT}/skills/swarm/references/plan-contract.md`
   - `${CLAUDE_PLUGIN_ROOT}/skills/swarm/references/model-policy.md`

2. Break the plan into items: `id`, `title`, the `files` each owns, the `check`
   that proves it, a `difficulty`, plus one whole-plan `final_check` and any
   `setup`. Where the plan does not say which files or which check, work them
   out from the repository and list them under `derived`. Do not ask the user
   questions for a preview; mark what you had to guess as derived.

3. Choose the mode the same way a real run does: run
   `git rev-parse --show-toplevel` and `git status --porcelain`. If this folder
   is the top of a git repository with nothing uncommitted it is git mode;
   anything else is shared mode.

4. Write the items to `.swarm/preview-input.json`, then run this and show the
   user its output exactly as printed:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs" preview --plan .swarm/preview-input.json
   ```

   Add `--mode shared` for shared mode. If the user's message names limits
   ("up to 12 agents"), add `--max-agents <n>` or `--max-authors <n>`. If it
   lists problems with the plan, fix the file and run it again.

5. After the output, add at most three plain lines of your own, only if they
   matter: a check that is too vague to verify, an item you had to guess a lot
   about, or a way to make it cheaper (for example two tiny items that could
   be one). Then end with:
   "To run it: `/swarm-orchestrator:swarm <the same plan>`".

Do not run `init`, do not launch agents, and do not change any file outside
`.swarm/`.
