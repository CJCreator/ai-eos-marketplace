---
name: security-assessment
description: AI-EOS procedure, used only inside an AI-EOS workflow (the project has engineering/.ai-eos/). Security and privacy assessment covering secret exposure, authentication and authorization, injection, dependency vulnerabilities, sensitive-data handling and logging, plus audit/privacy checks for regulated projects, without exposing secret values. Used by the security-engineer agent and as secure-coding guidance for AI-EOS backend engineers.
user-invocable: false
---

# Security assessment

`aieos` below means `node "${CLAUDE_PLUGIN_ROOT}/scripts/aieos.mjs"`.
**Roles:** as a *reviewer* (security-engineer), follow the full workflow and stay read-only. As an *implementer*
(backend-engineer), apply the checklist to the code you write inside your claimed ownership and report residual
risks. You do not run the review workflow or write findings for other tasks.

## Objective

Find exploitable weaknesses and sensitive-data risks in scope, prove each with a code location, and recommend a
fix, without exposing secrets and without claiming compliance.

## Required inputs

- Scope: changed files (review) or the repository (assessment); requirements with security/privacy needs.
- `ai-eos.config.json → regulated` (true enables the regulated-data checklist).

## Execution workflow

1. **Secrets.** `aieos scan secrets`. For each hit, confirm by location and rule. Report file/rule only.
   Check `.gitignore` covers env files; flag committed env files.
2. **Authentication and authorization.** Walk [references/security-checklist.md](references/security-checklist.md):
   identity established once, authorization at data access, object-level checks (IDOR), privilege boundaries.
3. **Input and output.** Validation at trust boundaries; injection sinks (SQL, NoSQL, shell, path, template, HTML);
   SSRF; deserialization; file uploads; output encoding.
4. **Sensitive data.** Logging of secrets/PII/PHI, error messages, caching, transport (TLS) and storage encryption evidence.
5. **Dependencies.** Run the project's read-only audit command if available and report real output. Never `audit fix`.
6. **Regulated projects.** Apply [references/regulated-data.md](references/regulated-data.md).
7. **Classify** findings: `blocker` (exploitable, exposes secrets/PHI, breaks auth), `major`, `minor`, `info`.

## Rules and constraints

- Never print, copy or quote secret values, tokens, keys or personal/health data. Use `<redacted>`.
- Never send code or data to external services. Never run active attacks against real environments.
- Never state or imply regulatory compliance. Report controls observed and gaps found.
- Reviewers are read-only for application code; fixes go through planned tasks.

## Expected outputs

- Findings in the agent report (imported into `engineering/review-report.md`) with severity, file, line and recommendation.
- Security notes for `release-notes.md` (severities and status only).

## Validation requirements

- Each finding is reproducible from its location. Each blocker includes the attack precondition and impact.
- The secret scan result is the real command output.

## Failure handling

- Audit tool unavailable or offline: report as a gap (`info`) and recommend a CI audit; do not claim "no vulnerabilities".
- Suspected live credential: report `blocker` "credential exposed in <file>" and recommend rotation, without the value.
