## Requirements (seeded for the node-chain fixture)

## REQ-001 — Words from text

| Field | Value |
|---|---|
| Type | functional |
| Priority | high |
| Status | approved |
| Business value | The content team gets word counts without a spreadsheet (TXT-7) |
| Verification method | test |
| Dependencies | — |
| Risks | — |

**Description:** Text is split into normalized words, without stop words.

**Functional expectations:**
- Words are runs of letters, digits and apostrophes, lower-cased and stripped of accents.
- Common English stop words are left out.

**Acceptance criteria:**
- AC-1: Given "The Café's menu", when it is processed, then the words are `cafe's` and `menu`.

## REQ-002 — Word-frequency report

| Field | Value |
|---|---|
| Type | functional |
| Priority | high |
| Status | approved |
| Business value | One command answers "which words do we overuse" (TXT-7) |
| Verification method | test |
| Dependencies | REQ-001 |
| Risks | — |

**Description:** A command reads a text file and reports its most frequent words.

**Functional expectations:**
- `node src/cli.js <input.txt> [--top N] [--out report.json]` prints the top N words (default 10) with counts, or writes JSON.

**Acceptance criteria:**
- AC-1: Given a file with "b a b", when the CLI runs with `--top 1`, then it prints `b 2`.

## REQ-003 — Documentation

| Field | Value |
|---|---|
| Type | non-functional |
| Priority | low |
| Status | approved |
| Business value | New users can run the tool without asking (TXT-7) |
| Verification method | review |
| Dependencies | REQ-001 |
| Risks | — |

**Description:** The README documents the word rules and the command.

**Acceptance criteria:**
- AC-1: Given the README, when a reader looks for the command, then it shows its usage and options.
