---
name: documentation-management
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Keeps engineering artifacts and project documentation (architecture, API, database, setup, configuration, decisions, limitations, debt, lessons) synchronized with the implementation, updating existing documents instead of duplicating them. Used during planning, execution and release (Stage 7).
user-invocable: false
---

# Documentation management (Stage 7)

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.

**Timing:** project docs outside `engineering/` are code-like changes. Plan them as task ownership (e.g. a `DOC-`
task or the owning task's globs) so they are verified with everything else. After verification, and at release
time, only `engineering/` artifacts may change; anything else makes the evidence stale.

## Objective

After every completed change, the documentation a developer would read matches what the code does, and the
reasons behind significant decisions are preserved.

## Required inputs

- Changed files and agent reports, `engineering/decisions.md`, `architecture.md`, `repo-analysis.md`.
- Existing project docs (README, `docs/`, API specs like OpenAPI, `CLAUDE.md`).

## Execution workflow

1. **Find affected docs.** For each change, search existing docs for the module, endpoint, config key or command.
   Update in place per [references/doc-sync-rules.md](references/doc-sync-rules.md). Create a new document only
   when no suitable one exists.
2. **API docs.** New or changed endpoints/contracts → update the API reference (OpenAPI/README section) with
   request, response, errors and auth.
3. **Database.** Schema changes → update data model docs and migration notes (including rollback).
4. **Setup and configuration.** New environment variables (names, purpose, defaults; never values), new commands,
   changed prerequisites.
5. **Architecture.** Update `engineering/architecture.md` and project architecture docs when boundaries or flows change.
6. **Decisions.** Append `DEC-NNN` entries to `engineering/decisions.md` for significant choices (context, decision,
   consequences, alternatives). To replace a decision, append a new entry that references the old one. The only edit
   allowed to an old entry is changing its `Status` line to `superseded by DEC-NNN`.
7. **Limitations, debt, lessons.** Append to the corresponding sections in `decisions.md`.

## Rules and constraints

- Never overwrite or delete historical decisions, evidence or logs.
- Only edit generated sections through `aieos` (they are marked `<!-- ai-eos:begin … -->`).
- Documentation describes actual behavior, with no aspirational claims and no secrets.
- Documentation edits in project docs follow the plan's ownership like any other file.

## Expected outputs

- Updated docs, new `DEC-NNN` entries, updated limitations/debt sections.

## Validation requirements

- Every changed public interface (endpoint, CLI flag, config key) appears in the docs.
- Relative links in edited Markdown resolve; `aieos trace` shows no traceability gaps caused by documentation tasks.

## Failure handling

- Docs owned by no task and outside the plan: list the needed updates as a follow-up finding (`minor`) or a
  planned documentation task.
