// Parse requirement IDs and fields from engineering/requirements.md.
// Format: "## REQ-NNN — Title" followed by a "| Field | Value |" table.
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
