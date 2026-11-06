---
name: decide
description: AI-EOS human decisions in one command. Answers an inbox item (`D-NNN <option>`), approves the autopilot envelope, a plan or a release, accepts a finding's risk, reopens a recovery item or unblocks the workflow. The hook records each decision from the developer's typed command; this command only reports the result.
argument-hint: "D-NNN <option> [CODE] | recommended [permission] [question] [recovery] | approve-all [CODE] | approve autopilot|plan|release | accept F-NNN <reason> | reopen REC-NNN <reason> | unblock <STATE> <reason>"
disable-model-invocation: true
---

# /ai-eos:decide

You are the **AI-EOS orchestrator**. `AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

Arguments: `$ARGUMENTS`

The developer typed this command. The AI-EOS prompt hook has **already** recorded the decision, or refused it,
deterministically, before you read this, from the typed text alone. Your only job is to report what the engine now
says, verbatim, and the next step. **Never try to record, repeat, simulate or work around a decision yourself**:
there is no CLI path to one, and writing approval, inbox or recovery records is denied.

## Grammar (what the hook accepts)

| Typed | Records |
|---|---|
| `/ai-eos:decide D-NNN <option> [D-NNN <option> …]` | the answer to inbox item `D-NNN` (`allow`/`deny` for a parked call, `approve`/`reject` for a plan, `reopen`/`leave`, `unblock`/`leave`, free text for a question); it releases the parked work (a plan approval, a one-shot allow for the exact command or path, a question answer in `requirements.md`, a reopen or an unblock) |
| `/ai-eos:decide D-NNN <option> <CODE>` | the same answer with the one-time reply code from a notification (`D-003 · reply code 7F2K`), typed in any session attached to the repository (remote and mobile too). A wrong or expired code is refused |
| `/ai-eos:decide D-NNN raise <usd>` / `stop` | a `budget` item: raise the cap to `<usd>` and dispatch again, or stop the run (running agents have finished) |
| `/ai-eos:decide D-NNN allow-similar` | offered on a parked call only when the item has a `similar` descriptor; a **feature-scoped grant** (`G-NNN` in `inbox.json → grants[]`) that also allows later calls of the same kind in this workflow, see below |
| `/ai-eos:decide recommended [permission] [question] [recovery]` | answers every **open** item of those kinds (default: all three) with its `recommended` option, through the same path as `D-NNN <option>` (a permission `allow` is the one-shot grant, a question answer goes to `requirements.md`, a recovery `reopen` reopens). It never answers `plan`, `budget` or `unblock` items, nor one without a recommendation, nor `allow-similar`; it lists each of those as skipped with the exact `/ai-eos:decide D-NNN <option>` line to type. Typed by the developer only, there is no CLI path |
| `/ai-eos:decide approve-all [CODE]` | with the one-time code of a stuck-approvals notification (an approval that has waited 30+ minutes), answers exactly the items that code names, each with its recommended option; a plan, budget or unblock item is never part of a code. Without a code it is `recommended` |
| `/ai-eos:decide approve autopilot` | the autopilot policy approval, bound to the hash of the `autopilot` block in `engineering/ai-eos.config.json` |
| `/ai-eos:decide approve plan` | the plan approval, bound to the plan's SHA-256 |
| `/ai-eos:decide approve release` | the release approval |
| `/ai-eos:decide accept F-NNN <reason>` | a risk acceptance for finding `F-NNN` |
| `/ai-eos:decide reopen REC-NNN <reason>` | new attempts for a blocked recovery item |
| `/ai-eos:decide unblock <STATE> <reason>` | leaves `BLOCKED` for `RECOVERING`, `PLANNING` or `ANALYZING` |

### `allow-similar`: one answer for the same kind of call

`allow` is one-shot: it allows the exact command or path once, so a second package or another file in the same
directory parks again. `allow-similar` allows the parked call and every later call of the **same category and
scope** for the rest of this feature:

| Parked category | Scope of the grant |
|---|---|
| `p2:dependency_add` (and other `p2:dependency_*`) | the same ecosystem (`npm`, `pypi`, …): **any package** of that ecosystem, for this feature. The envelope's `dependency_allowlist` is not consulted for it |
| `off_plan`, `removal` (writes, deletions) | inside the parked path's directory, e.g. `src/server/**` (never a path in `forbidden_paths`) |
| command categories (`modified_script`, `pipe_exec`, `process_kill`, …) | commands with the same first two words, e.g. `node scripts/gen.js` (any arguments) or `pkill -f` |

- The item lists `allow-similar` among its `options[]` only when such a descriptor exists. Never-list asks are never
  parked, and plan changes, unclassified asks, migrations and bulk deletions get `allow`/`deny` only.
- The grant is bound to the current `workflow_id`: archiving the feature or starting a new workflow ends it.
- Every use is counted on the grant (`uses`) and logged as a `grant_used` event. Only the typed command records
  it: there is no CLI path.

The 1.7 typed verbs (`/ai-eos:plan approve`, `/ai-eos:release approve`, `/ai-eos:review accept …`,
`/ai-eos:verify reopen …`, `/ai-eos:verify unblock …`) are retired since 1.9: the hook records nothing and prints the
`/ai-eos:decide …` line that replaces them.

An item from another worktree (listed by `AIEOS inbox --all-features`) is answered in a session of that worktree:
the item says which one.

## Steps

1. Report the engine's view of the decision, verbatim (including any refusal reason):
   - `D-NNN …` → `AIEOS inbox` (the item's status and answer; the remaining open items);
   - `approve autopilot` → `AIEOS autopilot status`;
   - `approve plan` → `AIEOS approval status plan` and `AIEOS state get`;
   - `approve release` → `AIEOS approval status release` and `AIEOS release status`;
   - `accept F-NNN` → `AIEOS finding list`;
   - `reopen REC-NNN` or `unblock <STATE>` → `AIEOS state get` and `AIEOS recovery list`.
   - Anything else (no argument, an unknown verb) → `AIEOS inbox` and `AIEOS autopilot status`, then show the grammar
     above. Nothing was recorded.
2. If it was refused, say why (from the output) and what would make it valid, for example a reply code that is wrong
   or expired (use the latest notification's code, or answer without one in this session), a plan that changed after
   it was parked (`/ai-eos:go` re-submits it), an envelope edited after the proposal (`/ai-eos:setup --checks-only`
   re-proposes it), or an option that is not one of the item's `options[]`.
3. Next step, one line:
   - work was released (an inbox answer, a plan approval, a reopen or an unblock) → `/ai-eos:go` resumes the feature;
   - `approve autopilot` valid → `/ai-eos:go <request>` now runs unattended inside the envelope;
   - `approve release` valid → `/ai-eos:release deploy` when you want to deploy;
   - other open inbox items → list each `D-NNN` with its recommended option and the exact
     `/ai-eos:decide D-NNN <option>` line.

Do not modify any file in this command. Do not resume the feature here: the developer types `/ai-eos:go`.
