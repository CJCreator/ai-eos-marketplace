---
description: Remove the branches and working folders that finished swarm runs left behind in this project. Lists them first and removes only what is already merged, after your yes.
disable-model-invocation: true
---

# Clean up after finished swarm runs

The user typed this command to tidy up. Removing a branch or a working folder
cannot be undone, so follow these steps exactly.

1. List what is left over:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs" leftovers
   ```

   - If it says a run is still in progress, tell the user and stop. Suggest
     finishing the run, or `/swarm-orchestrator:abandon`.
   - If it says nothing is left over, tell the user and stop.

2. Show the user the list as it is, then ask **one** question and stop:
   "Remove the N items that are already merged? The others stay." Name the
   ones that will stay and why (not merged, or uncommitted changes).

3. Only after the user says yes, run the commands the listing gave for the
   safe items, one command at a time:

   - `git worktree remove "<folder>"`
   - `git branch -d <branch>`

   Never add `--force`, `-f` or `-D`. If git refuses one, do not try another
   way: leave that item in place and tell the user what git said.

4. Run the listing again and report: what was removed, what is still there
   and why. Do not delete the `.swarm` folder; it holds the record of each run.

Items that are not merged hold work that exists nowhere else. Never remove
them from this command. If the user wants them gone, tell them the exact git
command and let them run it.
