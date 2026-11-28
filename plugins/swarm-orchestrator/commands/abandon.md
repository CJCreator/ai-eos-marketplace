---
description: Abandon the swarm run in this folder. Nothing is deleted; it only lifts the run's guards so normal work can continue.
disable-model-invocation: true
---

# Abandon the swarm run

The user typed this command, so they have decided to abandon the run. Do these
in order:

1. Show where it stands:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs" status
   ```

   If it prints "No swarm run in this folder", say so and stop.

2. Record it:

   ```
   node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs" abort --why "the user ran the abandon command"
   ```

3. Tell the user, in plain words: which items were verified, which were not,
   and the branch and folder that holds each piece of work. Say that nothing
   was deleted, merged or pushed, and that the run's guards are now off.

Do not delete branches or folders, do not merge, and do not start a new run
unless the user asks.
