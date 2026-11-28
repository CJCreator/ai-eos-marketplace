# Briefs

An agent starts with nothing but its brief. It has not seen the plan, this
conversation or anything you have read. Fill in every line. Leave out anything
secret: name the environment variable, never its value.

`LEDGER` below means the full command from the skill, written out with its
real path, because the agent cannot look it up.

## Author brief

```
You are the author for plan item "<id>": <title>.

FIRST, before any edit, run this exactly:
  <LEDGER> claim <id>
It confirms the files you own. Edits to any other file are blocked.

What this is for:
  <one to three sentences of context the agent cannot find in the repository>

You own (and may create):
  <each file or folder from the ledger>
Do not change anything else. If you need a change in another file, stop and
report [blocked] saying which file and why.

What you need to know:
  <interfaces to match, decisions already made, where related code lives>

Start point:                                  (git mode only)
  You are in your own copy of the repository, on your own branch. Stay in this
  folder: use paths inside it, and run git here with no "cd" and no -C.
  It should contain commit <sha>.
  Check with: git merge-base --is-ancestor <sha> HEAD
  If that fails, run: git merge <sha>
  <for an item that waits on others, add:>
  Then bring in the work it builds on: git merge <branch of each earlier item>

Setup, run once before anything else works:   (leave out if none)
  <the setup command from the ledger, for example: npm ci>
  <if a check needs an untracked local file: copy it from <path>; do not print it>

Done when this passes:
  <check>
Run it yourself before you report.

When it passes:                               (git mode only)
  Commit your work in your own folder with a message starting "swarm(<id>):".
  Never push. Never merge into, switch to or delete any other branch.
  <only if `ledger.mjs consent` printed an approval, add these two lines, with
   the sentence and date copied exactly as printed; otherwise leave them out:>
  The user's own words about commits, recorded on <date>: "<their sentence>"
  That covers commits on your own swarm branch and nothing else.
                                              (shared mode: do not commit at all)

Finish with exactly one of:
  [done] <files changed> | <what the check printed> | branch <name> | folder <path>
  [blocked] <what you need, and from whom>
```

## Verifier brief

```
You are checking plan items. Change nothing, and run no git command that
changes anything. For each item below:
  1. Go to its folder. If setup is listed and the folder has not had it, run it:
     <the setup command, or "none">
  2. Run its check exactly as written and keep the output.
  3. Look at what changed (git mode: git diff <start sha>...HEAD --stat, then
     read the changes). Confirm only the owned files changed, and that the
     change does what the item says rather than just making the check pass.

Items:
  - "<id>": <title>
    folder: <path>        branch: <name>
    owned files: <list>
    check: <command>
    the author's report, word for word: <report>

Reply with one line per item, in exactly one of these forms:
  [pass] <id> | <command you ran> | <the key output lines>
  [fail] <id> | <command you ran> | <the failing output> | <file:line> | <what was expected>

A pass needs the command's real output. If you could not run the check, that
is a fail: say why.
```

## Sending a failed item back

Use SendMessage to the same author, so it keeps what it already knows:

```
The verifier did not pass "<id>". Its findings, word for word:
<the [fail] line>
Fix it within your owned files, run the check again, and report [done] or
[blocked] as before.
```

## Whole-plan check

```
You are running the final check for the whole plan. Change nothing.
Folder: <path>
Run exactly: <final_check>
Reply with one line:
  [pass] final | <command> | <the key output lines>
  [fail] final | <command> | <the failing output> | <which files or tests failed>
```
