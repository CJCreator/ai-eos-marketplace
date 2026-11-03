// Read-only check of the project's Claude Code permission rules against the AI-EOS template
// (`aieos config install-settings --check`, and the first-contact line of the SessionStart hook).
// Never writes, never throws.
import fs from 'node:fs';
import path from 'node:path';
import { pluginRoot } from './paths.mjs';

const LISTS = ['allow', 'ask', 'deny'];

function readSettings(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * { installed, file, exists, missing: [rule…], missing_by_list: { allow, ask, deny } }.
 * `file` is the settings file `install-settings` would write (settings.local.json with `local`). With
 * `union` the rules of settings.json and settings.local.json count together (the hook's view: Claude Code
 * merges both). installed = every template rule of allow, ask and deny is present.
 */
export function installSettingsStatus(root, { local = false, union = false } = {}) {
  const file = path.join(root, '.claude', local ? 'settings.local.json' : 'settings.json');
  const files = union ? [path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json')] : [file];
  const template = readSettings(path.join(pluginRoot(), 'templates', 'claude-settings.project.json')) || {};
  const have = Object.fromEntries(LISTS.map((k) => [k, new Set()]));
  for (const f of files) {
    const s = readSettings(f);
    for (const k of LISTS) for (const r of Array.isArray(s?.permissions?.[k]) ? s.permissions[k] : []) have[k].add(r);
  }
  const missingByList = Object.fromEntries(LISTS.map((k) => [k, (template.permissions?.[k] || []).filter((r) => !have[k].has(r))]));
  const missing = LISTS.flatMap((k) => missingByList[k]);
  return { installed: missing.length === 0, file, exists: fs.existsSync(file), missing, missing_by_list: missingByList };
}
