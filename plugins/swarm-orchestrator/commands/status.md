---
description: Show where the swarm run in this folder stands, item by item, with the proof for each verified item.
---

# Swarm status

Run this and show the user its output as it is, without adding or inferring
anything:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs" status
```

Then, in one or two plain sentences, say what is being waited on: running
agents, or a decision from the user. If it prints "No swarm run in this
folder", say so and stop. Do not start, continue or change a run from this
command.

If the run is `active` or `waiting_user` and the user is not in the middle of
it, add one line: while it stays open, pushes and merges in this folder are
blocked; `/swarm-orchestrator:abandon` lifts that without deleting anything.
