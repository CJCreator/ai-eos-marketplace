# Regulated data (healthcare and similar)

Applies when `ai-eos.config.json → regulated` is `true`. AI-EOS reports observed controls and gaps. **It never
determines or claims compliance** with HIPAA, GDPR, HITRUST, ISO 27001, IEC 62304 or any other framework. That
requires qualified human review.

## Data inventory
- Which fields are PHI/PII? Where are they stored, cached, logged, exported?
- Is collection minimized to what the feature needs?

## Access and audit
- Access to sensitive records is authorized per user and per record, with least privilege.
- An audit trail records who accessed/changed which record and when, and is append-only.
- Break-glass/emergency access is logged and reviewable.

## Protection
- Transport encryption (TLS) required for all endpoints handling sensitive data; evidence in configuration.
- Encryption at rest for databases, backups and file storage, with evidence or a documented assumption.
- Keys and secrets in a managed secret store, never in code or images.

## Lifecycle
- Retention and deletion rules are implemented (or explicitly out of scope) and tested.
- Test fixtures and seed data contain **synthetic** data only.
- Exports and reports respect the same access rules as the UI/API.

## Change control evidence
- Requirements, approvals, test evidence and release approvals are traceable (AI-EOS artifacts help but do not replace the organization's quality system).
- Record in `decisions.md` any security-relevant trade-off and who accepted it.

Report each gap as a finding: `blocker` if PHI can be exposed or modified without authorization, `major` for missing
audit/encryption evidence, `minor` for documentation gaps.
