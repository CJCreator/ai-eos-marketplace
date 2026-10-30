# Documentation sync rules

| Change | Update |
|---|---|
| New/changed endpoint | API reference (OpenAPI or README API section); examples; error codes |
| New config/env var | Configuration docs + `.env.example` (placeholder value only) |
| New command/script | README "Development" section, `CLAUDE.md` commands list |
| Schema/migration | Data model docs; migration and rollback notes |
| Module boundary change | `engineering/architecture.md`, project architecture docs, diagrams |
| Behavior change visible to users | User docs/CHANGELOG (via release task) |
| Known limitation discovered | `engineering/decisions.md` → Known limitations |
| Shortcut taken | `engineering/decisions.md` → Technical debt register, with follow-up |

## Decision entry

```markdown
## DEC-007 — Read version from package.json at startup
- Date: 2026-10-30
- Status: accepted
- Context: /api/health must report the deployed version (REQ-001).
- Decision: Read package.json once at startup; no build-time injection.
- Consequences: Version is correct for source deployments; bundled builds must ship package.json.
- Alternatives considered: build-time env var (rejected: needs CI changes, P2).
```
