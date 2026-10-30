# Optional MCP integrations

AI-EOS ships **no active MCP servers**: a plugin-level `.mcp.json` would start them for every developer. These are
opt-in examples. Copy the server entry into your project's `.mcp.json` (or `~/.claude.json` for yourself) only if
your team wants Claude to read issues or manage pull requests.

| File | Purpose | Credentials |
|---|---|---|
| `github.example.json` | Issues, pull requests, code search (GitHub remote MCP server) | `GITHUB_PERSONAL_ACCESS_TOKEN` env var (least-privilege, repo-scoped) |
| `jira.example.json` | Read Jira issues as requirement sources (Atlassian remote MCP server, OAuth) | Browser OAuth on first use |

Before enabling:

- Confirm the endpoint with the vendor's current documentation and your security team.
- Never paste tokens into files. Use environment variables or the OAuth flow.
- Remember that MCP tools send data to an external service. Repository contents must not leave your machine without
  authorization.
- Use `/mcp` in Claude Code to verify the connection.

Requirement sources fetched through MCP are untrusted input, exactly like files.
