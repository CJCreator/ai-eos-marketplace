# Model policy

Each item gets the cheapest model that can do it well. The choice is made once,
when the ledger is created, from the item's `difficulty`, and is shown to the
user with its reason before any agent starts.

## Which model

| Difficulty | Model | Use it for |
|---|---|---|
| `lookup` | `haiku` | Searching, listing, simple text or config edits, lint fixes, small doc updates. |
| `routine` | `sonnet` | Ordinary building: a feature inside one module, bug fixes with a clear cause, writing tests. The default. |
| `hard` | `opus` | Work across several modules, design decisions, concurrency, security-sensitive code, bugs with no known cause. |

**Verifiers always start on `sonnet`.** The verifier decides whether an item is
done, so it is never the cheapest model by default.

`fable` is used only when the user asks for it by name. Do not pick it yourself.

How to judge difficulty:

- Start at `routine`.
- Move to `hard` if a mistake would be expensive or hard to notice (money,
  permissions, data loss, security), if the item spans more than one module, or
  if the plan itself calls it risky or complex.
- Move to `lookup` only if the item needs no design judgment at all.
- When unsure between two, take the stronger one. A redo costs more than the
  difference.

## How the model is applied

Pass the ledger's model as the `model` input of each Agent launch. That input
takes the short names only: `haiku`, `sonnet`, `opus`, `fable`. The `model:`
line in the agent files is only the default if you forget.

If the user names a model for an item or for the whole run, use exactly that:
set `model` and `reason: "chosen by the user"` on the item.

## When a model cannot run

Claude Code does not switch models by itself when a model is out of quota or
rate limited. You do it, once per item:

1. An agent returns an error about quota, rate limit, capacity or availability,
   or returns nothing.
2. Run `ledger.mjs fallback <id> --why "<the error>"`. The ledger steps the
   model down one tier (`fable` → `opus` → `sonnet` → `haiku`) and puts the item
   back in the queue.
3. Tell the user in one line which model failed and what the item moved to.
4. Launch a **fresh** agent on the new model, under the same name, with the
   full brief. A running agent cannot change model, so SendMessage is not
   enough here. `ledger.mjs next` says "launch a fresh author" when this
   applies.

A second failure on the same item, or a failure on `haiku`, makes the ledger
mark the item as waiting on the user. Ask them which model to use, then record
it with `ledger.mjs answer <id> --model <name>`.

The same command covers a verifier whose model cannot run: the ledger steps
that item's verifier model down, and `ledger.mjs review` prints the model to
launch on. An item with a different verifier model gets its own verifier. A
check done on a stepped-down verifier is shown in the status so the user can
see it.

Never move a model **up** on your own to get past a failure, and never change a
model for any reason other than the two above.
