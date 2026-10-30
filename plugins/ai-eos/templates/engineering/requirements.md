# Requirements

> Maintained by AI-EOS (`/ai-eos:analyze`, requirement-analyst).
> **Stable IDs:** `REQ-NNN`. Never renumber, reuse or delete an ID; set its Status to `deferred` or `rejected` instead.
> `aieos trace` parses headings of the exact form `## REQ-NNN — Title` and the field table below each one.
> Never invent business requirements. Unknowns go to **Open questions**.

## Business objective

_State the business goal in the stakeholders' words. Cite the source (issue, spec, conversation)._

## Sources

| Source | Location | Notes |
|---|---|---|

## User roles

| Role | Description | Key needs |
|---|---|---|

## Constraints

- _Technical, legal, timeline or platform constraints stated by stakeholders._

## Security, privacy and compliance considerations

- _Data classes handled (PII/PHI/payment), authentication/authorization needs, audit needs. Never claim compliance._

## Requirement format

Copy this block for each requirement (the fenced example is ignored by the parser):

```markdown
## REQ-001 — Short imperative title

| Field | Value |
|---|---|
| Type | functional |
| Priority | high |
| Status | proposed |
| Business value | Why this matters, in one sentence |
| Verification method | test |
| Dependencies | REQ-000, external system X |
| Risks | What could go wrong |

**Description:** One paragraph.

**Functional expectations:**
- Observable behavior 1

**Acceptance criteria:**
- AC-1: Given <context>, when <action>, then <observable result>.
```

Allowed values: Type `functional | non-functional`; Priority `critical | high | medium | low`;
Status `proposed | approved | implemented | verified | deferred | rejected`;
Verification method `test | inspection | demo | analysis`.

## Requirements

_No requirements recorded yet._

## Open questions

| ID | Question | Impacts | Asked | Answer | Status |
|---|---|---|---|---|---|
