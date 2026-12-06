# Plan contract

The coordinator turns the user's plan into `.swarm/plan-input.json`, then runs
`ledger.mjs init --plan .swarm/plan-input.json`. The ledger checks the file and
refuses with a list of every problem if it is not ready.

## Format

```json
{
  "goal": { "title": "Decouple email and add webhooks", "line": "Two modules, tested together." },
  "final_check": "npm test",
  "setup": "npm ci",
  "items": [
    {
      "id": "email-formatter",
      "title": "Refactor the email formatter",
      "files": ["src/email/formatter.js", "tests/email_test.js"],
      "check": "node --test tests/email_test.js",
      "difficulty": "routine",
      "derived": ["check"]
    },
    {
      "id": "webhook-dispatcher",
      "title": "Add the webhook dispatcher with retries and signing",
      "files": ["src/webhooks/"],
      "check": "node --test tests/webhook_test.js",
      "difficulty": "hard"
    },
    {
      "id": "notify-docs",
      "title": "Document both channels",
      "files": ["docs/notifications.md"],
      "check": "grep -q 'Webhook' docs/notifications.md && grep -q 'Email' docs/notifications.md",
      "difficulty": "lookup",
      "needs": ["email-formatter", "webhook-dispatcher"]
    }
  ]
}
```

## Fields

| Field | Required | Meaning |
|---|---|---|
| `goal.title` | yes | The goal in 4 to 8 words. |
| `goal.line` | no | Where it should end up, at most 12 words. |
| `final_check` | recommended | One command that proves the whole plan works together, such as the full test suite or the build. |
| `setup` | when needed | What a fresh copy of the project must run before any check works, for example `npm ci`. In git mode every agent starts in a fresh copy with no installed packages and no untracked files. |
| `items[].id` | yes | Lowercase letters, numbers and dashes, at most 40 characters. Named for the outcome, never `task-1`. |
| `items[].title` | yes | What this item delivers. |
| `items[].files` | yes | Every file or folder this item may change, including new files and its tests. End folders with `/`. Wildcards such as `*.md` are refused: name the files or the folder. |
| `items[].check` | yes | How a verifier proves it is done. See below. |
| `items[].difficulty` | no | `lookup`, `routine` (default) or `hard`. Sets the model. |
| `items[].model`, `reason` | no | A hand-picked model. Needs a reason. Use only when the user asked for it. |
| `items[].needs` | no | Ids of items that must be verified before this one starts. |
| `items[].derived` | no | Names of the fields you inferred because the plan did not state them. |

## What the ledger works out

- **Clashes.** Two items clash when one lists a file the other also lists, or a
  folder that contains it. The later item waits until the earlier one is
  verified. You do not sequence items yourself.
- **Waves.** Items with nothing to wait for are wave 1 and run together. An
  item's wave is one more than the highest wave it waits on.
- **Size.** One author per item plus about one verifier per three. If that is
  more than the agent limit (8 unless the user named another), `init` refuses
  and you ask the user. A plan of seven or more items needs that question once.

Files are project-relative: no leading "/", no drive letter such as `C:`, and no
`..` segment (a space around a segment does not help). `after` and `wave` are
computed by the ledger and are refused if a plan sets them; say what an item
waits for with `needs`.

## Changing an item after the run has started

Only on the user's say-so, quoting them:

```
ledger.mjs amend <id> --files "src/a.js,src/b/" --check "<new check>" --words "<what the user said>"
```

The ledger works out the waves again. An item that is being built or checked
cannot be amended until its agent reports.

## Setup and local files

A check that needs installed packages will fail in a fresh copy unless the
agent installs them first, so put the install command in `setup`. If a check
needs an untracked local file such as `.env`, tell the agent in its brief the
path to copy it from. Never put the file's contents in the brief.

## A good check

A check is good when a stranger can run it and get an unambiguous pass or fail.

- Best: a test command scoped to the item, for example `npm test -- email`.
- Good: a build, type check or lint command that fails if the item is wrong.
- Acceptable when no test can exist: a precise inspection, for example
  "`docs/setup.md` has a section titled Install that lists all three commands in
  `package.json` scripts". Mark it under `derived`.
- Not a check: "works correctly", "looks good", "implemented as described".

If the plan gives no check and you cannot write a real one, ask the user. An
item with a vague check cannot be verified, and an unverified item is not done.

## When to ask the user before starting

Ask once, with every gap in one message, only when:

- you cannot tell which files an item covers, and the choice changes what is built
- an item has no checkable outcome
- two items contradict each other
- the plan needs more agents than the limit allows

Everything else: decide, record it under `derived`, and proceed.
