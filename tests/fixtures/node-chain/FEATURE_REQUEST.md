# Feature request: word-frequency report

**From:** Content team · **Ticket:** TXT-7

We want a command-line tool that reads a text file and writes its most frequent words.

1. Text is split into words (letters, digits and apostrophes), lower-cased and stripped of accents.
2. Common English stop words ("the", "and", "of", …) are left out of the counts.
3. `node src/cli.js <input.txt> [--top N] [--out report.json]` prints the top N words (default 10) with their
   counts, or writes them as JSON.
4. The README documents the tool.

Out of scope: languages other than English, stemming.
