# Incremental review during a run (loaded by `ai-eos:ship` §1 step 3 when a review is due)

`AIEOS` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`. Skip all of it with `--no-review`.

**When.** Look at `AIEOS review pending --kind code --json` as tasks become VERIFIED. Review when `due` is true
(`min_pending` or more pending, default 8, config `review.min_pending`) or when slots would otherwise sit idle (nothing
dispatchable, slots free, VERIFIED tasks unreviewed). Then:

1. **Slice.** `AIEOS review pending --kind code --slices N --json` and the same with `--kind security`. N = reviewers in
   parallel: 1 up to about 150 changed lines (`scope.lines`; the `models.review_small_diff_lines` threshold), otherwise
   about one per 150 lines, at most 4. Each slice has `task_ids`, `files`, `unowned`, `lines`, `sensitive` and its own
   `model` (a small non-sensitive slice runs on sonnet, a large or sensitive one on opus;
   `AIEOS config models --review --scope pending --kind <kind> --json` sizes the whole pending scope the same way).
2. **Security only where needed.** When the security call says `needed: false` (no sensitive path, no P2 task, project
   not regulated), run no security reviewer and record why:
   `AIEOS review mark <TASK>... --kind security --reason skipped-low-risk` (with slices: review the slices with
   `needed: true`, record the others the same way). The final review still covers those tasks.
3. **Reserve, then launch only what is admitted** (`skills/multi-agent-execution/references/reservations.md`): one
   `AIEOS lock reserve --ids REVIEW-NNN,REVIEW-MMM --agent code-reviewer --model <slice model>` per model (`SEC-NNN` with
   `--agent security-engineer`), one consecutive ID per slice. Launch in the background, in the same message as the next
   task dispatches, each prompt naming its slice (task IDs and files). Re-reserve queued IDs each time an agent finishes.
4. As each reviewer reports, handle its findings as in ship §2 step 4, then mark that slice's tasks:
   `AIEOS review mark <TASK>... --kind code --reviewer REVIEW-NNN` (or `--kind security --reviewer SEC-NNN`). `review
   mark` takes only VERIFIED tasks and refuses the whole call if one is not.
