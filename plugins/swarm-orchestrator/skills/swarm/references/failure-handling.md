# When something goes wrong

Every case ends in a ledger command, so the record stays true. `LEDGER` is the
command given in the skill.

| What happened | What you do |
|---|---|
| An author reports `[blocked]` and the plan answers it | SendMessage the answer to the same author. No ledger change. |
| An author reports `[blocked]` and only the user can answer | `LEDGER wait <id> --question "<what it needs>"`, ask the user, end your turn. When they reply: `LEDGER answer <id>`, then `LEDGER start <id>` and pass the reply to the same author with SendMessage. |
| An author asks for a file outside its item | Do not allow the edit. If another item owns the file, tell the author to work with what that item provides. If no item owns it, ask the user whether to widen the item (`LEDGER wait <id> …`). After a yes: `LEDGER answer <id>`, `LEDGER amend <id> --files "<full new list>" --words "<their words>"`, `LEDGER start <id>`, then tell the author. |
| An author's check cannot run in its fresh copy (missing packages, missing local file) | Add the setup step or the path to copy from, and send it to the author with SendMessage. Never paste a secret. |
| An agent returns an error about quota, rate limits or availability | `LEDGER fallback <id> --why "<error>"`, tell the user, launch a fresh agent on the new model under the same name. See the model policy. |
| An agent returns nothing usable, or stops part way | SendMessage "continue from where you stopped" once. If that fails: `LEDGER requeue <id> --why "<what happened>"` and launch a fresh agent with the same brief. |
| An agent no longer answers SendMessage (after a restart, say) | `LEDGER requeue <id> --why "agent lost"`, launch a fresh one. Its folder and branch are still there; name them in the new brief. |
| The verifier fails an item | `LEDGER verdict <id> --fail …`, then `LEDGER start <id>` and send the findings word for word to the same author. |
| The same item fails its check twice | The ledger marks it `failed`. Stop. Show the user both sets of evidence and ask: try again (`LEDGER retry <id>`), change the item, or stop. |
| An author and a verifier disagree about what "done" means | The check in the ledger decides. If the check itself is wrong, that is a plan change: ask the user. |
| An agent repeats the same failing step | Agents are told to stop after three tries and report `[blocked]`. Treat it as blocked. |
| The ledger refuses for the author or agent limit | Wait for a running agent to finish, or reuse an idle one with SendMessage. If that is not enough, ask the user; after a yes, `LEDGER limits --max-agents <n> --words "<their words>"`. |
| The ledger says it is busy | You ran two ledger commands at once. Run them one at a time. |
| A merge conflicts | `git merge --abort`, `LEDGER reopen <id> --why "conflict with <other>"`, send it to its author to bring in the other branch and resolve it there. Once verified again it is merged again. |
| The whole-plan check fails | `LEDGER final --fail …`, find the item responsible, `LEDGER reopen <id> --why "…"`. If you cannot tell which item, ask the user. |
| The verifier running the whole-plan check is lost or returns nothing | `LEDGER requeue --final --why "<what happened>"`, then `LEDGER final --start --agent <verifier>` again. |
| `LEDGER merged <id>` is refused | Git does not see that branch in the user's branch. Run the merge, check it succeeded, then record it. |
| An author says it may not commit because of a rule the user has set | The user's rule wins. `LEDGER wait <id> --question "May the authors commit to their own swarm branches?" --about commits` and ask the user exactly that. When they reply, `LEDGER answer <id>`, then `LEDGER consent`. If it now shows their approval, `LEDGER start <id>` and pass the printed line to the author exactly. If it shows none, their reply was not a plain yes: do not treat it as one. Tell them what the authors need and ask again, or follow what they said instead. Never tell an agent to set a user's rule aside. |
| The user says authors may not commit | The record is cleared automatically. In git mode the work cannot be merged without commits, so tell the user the choice: allow commits on swarm branches, or abandon and rerun with a folder that has uncommitted changes (shared mode, one agent at a time, no commits). |
| The whole-plan check cannot be run at all | That is the user's decision: ask, then `LEDGER final --skip --why "<reason>" --words "<their words>"`. |
| The user answers the merge question with something other than yes or no | Treat it as no decision yet. Answer them, ask again, and end your turn. |
| The safety hook blocks a command | It is doing its job. Do not look for another way to run the same thing. If the action is truly needed, ask the user. |
| The stop gate keeps stopping you | Run `LEDGER next` and do what it lists. If you believe it is wrong, `LEDGER wait --run --question "…"` and ask the user. |
| The user says stop | `LEDGER abort --why "<their words>"`. Nothing is deleted. Tell them what is verified and where each branch is. |
| Your context was summarised or the session restarted | `LEDGER status`, then `LEDGER next`. In a new session, `LEDGER adopt` first. |

## What the gate does not catch

The stop gate lets you end your turn while agents are running, because that is
how you wait for them. If an agent dies without reporting, nothing wakes you.
When you are next woken for any reason, run `LEDGER next`; an item that has been
`building` or `checking` with no report from its agent should be checked with
SendMessage, then requeued if there is no answer.
