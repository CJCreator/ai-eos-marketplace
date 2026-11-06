// Parse requirement IDs and fields from engineering/requirements.md.
// Format: "## REQ-NNN — Title" followed by a "| Field | Value |" table.
import fs from 'node:fs';
import path from 'node:path';
import { readText } from './io.mjs';
import { workspace } from './paths.mjs';

const HEADING = /^(#{2,4})\s+(REQ-\d{3,})\s*(?:—|–|-|:)\s*(.+?)\s*$/;
// Closed requirements: not planned again. `implemented`/`verified` are set by `aieos archive` (or by hand).
export const INACTIVE_STATUSES = new Set(['deferred', 'rejected', 'implemented', 'verified']);

/** Remove fenced code blocks and HTML comments so examples are never parsed as requirements. */
export function stripNonContent(text) {
  return String(text)
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');
}

export function parseRequirements(text) {
  const lines = stripNonContent(text).split('\n');
  const reqs = [];
  const duplicates = [];
  let current = null;
  for (const line of lines) {
    const m = HEADING.exec(line);
    if (m) {
      if (reqs.some((r) => r.id === m[2])) duplicates.push(m[2]);
      current = { id: m[2], title: m[3], fields: {} };
      reqs.push(current);
      continue;
    }
    if (/^#{1,2}\s/.test(line)) {
      current = null;
      continue;
    }
    if (!current) continue;
    const row = /^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*$/.exec(line);
    if (row && !/^-+$/.test(row[1]) && row[1].toLowerCase() !== 'field') {
      current.fields[row[1].toLowerCase()] = row[2];
    }
  }
  return {
    requirements: reqs.map((r) => ({
      id: r.id,
      title: r.title,
      type: (r.fields.type || '').toLowerCase() || null,
      priority: (r.fields.priority || '').toLowerCase() || null,
      status: (r.fields.status || 'proposed').toLowerCase(),
      verification: (r.fields['verification method'] || '').toLowerCase() || null,
    })),
    duplicates,
  };
}

export function loadRequirements(root) {
  const text = readText(workspace(root).md('requirements.md'), '');
  return parseRequirements(text);
}

export function activeRequirements(root) {
  return loadRequirements(root).requirements.filter((r) => !INACTIVE_STATUSES.has(r.status));
}

/**
 * Record an assumption made for a requirement (1.11.0): appends `- REQ-NNN: <text>` under an "## Assumptions" heading
 * in requirements.md, creating the heading at the end when it is missing. An identical line is not added twice.
 * Returns true when the line was written.
 * @param {string} root project root
 * @param {string} requirementId e.g. REQ-001
 * @param {string} text the assumption, one line
 */
export function recordAssumption(root, requirementId, text) {
  const file = workspace(root).md('requirements.md');
  const body = readText(file, '') || '';
  const line = `- ${requirementId}: ${String(text).replace(/\s+/g, ' ').trim()}`;
  const lines = body.split('\n');
  if (lines.includes(line)) return false;
  const at = lines.findIndex((l) => /^##\s+Assumptions\s*$/.test(l));
  if (at === -1) {
    const head = body.replace(/\s+$/, '');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${head}${head ? '\n\n' : ''}## Assumptions\n\n${line}\n`);
    return true;
  }
  // Insert after the last non-blank line of the section (before the next heading of level 1 or 2, or at the end).
  let end = at + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end += 1;
  let last = end - 1;
  while (last > at && lines[last].trim() === '') last -= 1;
  lines.splice(last + 1, 0, line);
  fs.writeFileSync(file, lines.join('\n'));
  return true;
}
