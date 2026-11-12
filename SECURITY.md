# Security Policy

## Supported versions

Security fixes are provided for the latest released version only. Older versions are not supported.

## Reporting a vulnerability

Report vulnerabilities privately with GitHub private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue or pull request that contains exploit details.

## Scope

In scope:

- Bypasses of the guard hooks (shell, path, read and write, or secret guards) that the documented controls should block
- Forgery of evidence or approval records through the CLI
- Leakage of secrets into committed files

## Documented limits

These are known and documented, so they are not vulnerabilities on their own:

- Hooks are guardrails, not a security boundary. The OS sandbox and permission rules are the boundary.
- Approval records are protected but not cryptographically signed.

Read the full threat model and known limitations in [plugins/ai-eos/docs/security.md](plugins/ai-eos/docs/security.md).
