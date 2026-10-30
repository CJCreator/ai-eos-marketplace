# Security review checklist

## Secrets and configuration
- No credentials, tokens, private keys or connection strings with passwords in code, tests, fixtures or docs.
- Env files ignored by git; examples use placeholders; secrets come from env/secret manager.
- Debug modes, verbose errors and default credentials disabled for production configuration.

## Authentication
- Passwords hashed with a slow KDF (bcrypt/scrypt/argon2/PBKDF2); no custom crypto.
- Session/token: secure + HttpOnly + SameSite cookies or properly validated JWTs (signature, `exp`, `aud`, algorithm pinned).
- Rate limiting / lockout on credential endpoints; no user enumeration in messages.

## Authorization
- Every data access checks the caller's rights to *that object* (no IDOR).
- Role checks server-side; UI hiding is not authorization.
- Admin/maintenance endpoints protected and not exposed by default.

## Input handling
- Validate type, length, range, format at the boundary; reject unknown fields where the project does.
- Parameterized queries/ORM; no string-built SQL/NoSQL queries.
- No shell execution with user input; if unavoidable, argument arrays, never a shell string.
- Path inputs normalized and confined to a base directory.
- HTML output escaped by the template engine; no `innerHTML`/`dangerouslySetInnerHTML` with untrusted data.
- Outbound requests to user-supplied URLs restricted (SSRF).
- Request body/upload size limits; safe deserialization.

## Web
- CORS restricted to known origins; CSRF protection for cookie-authenticated state changes.
- Security headers where the stack supports them (CSP, X-Content-Type-Options, frame-ancestors).

## Logging and errors
- No secrets, tokens, passwords, PII/PHI in logs or error responses.
- Errors return generic messages; details go to server logs with correlation IDs.

## Dependencies
- Lockfile present; no unpinned git/URL dependencies; audit results reviewed.
