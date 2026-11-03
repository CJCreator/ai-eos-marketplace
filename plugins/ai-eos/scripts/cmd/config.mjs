import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { spawnSync } from 'node:child_process';
import { agentModels, BY_COMPLEXITY, reviewModels } from '../lib/models.mjs';
import { sensitiveKind } from '../lib/policy.mjs';
import { UsageError } from '../lib/errors.mjs';
import { pluginRoot } from '../lib/paths.mjs';
import { installSettingsStatus } from '../lib/settings-check.mjs';
import { buildPromptsReport } from '../lib/timing.mjs';

export async function run({ root, args, flags = {}, out }) {
  const [sub = 'validate'] = args;
  if (sub === 'validate') {
    const { config, errors, present } = loadConfig(root);
    if (!present) {
      out.print('No engineering/ai-eos.config.json: built-in defaults apply.', { ok: true, present, config });
      return 0;
    }
    if (errors.length) {
      out.print(`ai-eos.config.json is invalid (defaults are being used):\n- ${errors.join('\n- ')}`, { ok: false, errors });
      return 1;
    }
    out.print('ai-eos.config.json is valid.', { ok: true, config });
    return 0;
  }
  if (sub === 'settings-template') {
    const file = path.join(pluginRoot(), 'templates', 'claude-settings.project.json');
    const text = fs.readFileSync(file, 'utf8');
    out.print(
      `Project settings template (merge into .claude/settings.json yourself; plugins cannot install permissions):\n${file}\n\n${text}`,
      { ok: true, file, template: JSON.parse(text) },
    );
    return 0;
  }
  if (sub === 'models' && flags.review) {
    // Reviewer models sized to the change under review (git diff against the base plus untracked files).
    const { config } = loadConfig(root);
    const diff = measureDiff(root, flags.base && flags.base !== true ? String(flags.base) : null, config);
    const models = reviewModels(config, diff);
    out.print(
      [`Review of ${diff.files} file(s), ${diff.lines} changed line(s) against ${diff.base}${diff.sensitive.length ? `; sensitive: ${diff.sensitive.join(', ')}` : ''}:`,
        ...Object.entries(models).map(([a, r]) => `  ${a.padEnd(22)} ${r.model.padEnd(8)} ${r.reason}`)].join('\n'),
      { ok: true, diff, review_models: Object.fromEntries(Object.entries(models).map(([a, r]) => [a, r.model])), reasons: models },
    );
    return 0;
  }
  if (sub === 'models') {
    // Model routing table: per agent (analysts, reviewers) and per task complexity (implementation).
    const { config } = loadConfig(root);
    const agents = agentModels(config);
    const byComplexity = { ...BY_COMPLEXITY, ...(config.models?.by_complexity || {}) };
    const lines = [
      `Model routing${config.models?.enabled === false ? ' (DISABLED: every agent inherits the session model)' : ''}:`,
      ...Object.entries(agents).map(([a, r]) => `  ${a.padEnd(22)} ${r.model.padEnd(8)} ${r.reason}`),
      `  implementation tasks by complexity: ${Object.entries(byComplexity).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      `  P2/critical tasks at least: ${config.models?.sensitive_min || 'n/a'} · escalate on recovery: ${config.models?.escalate_on_recovery !== false}`,
    ];
    out.print(lines.join('\n'), { ok: true, agents: Object.fromEntries(Object.entries(agents).map(([a, r]) => [a, r.model])), reasons: agents, by_complexity: byComplexity, models: config.models });
    return 0;
  }
  if (sub === 'install-settings') {
    // Merge the template's permissions into the project's Claude Code settings. Existing rules and
    // settings are kept; rules are only added. Run by the developer (the guard asks to confirm it).
    const local = flags.local === true || flags.local === 'true' || args.includes('--local');
    if (flags.check) {
      // Read-only: are the template's rules already in the settings file this command would write?
      const st = installSettingsStatus(root, { local });
      out.print(
        st.installed
          ? `AI-EOS permissions are installed in ${st.file}.`
          : `AI-EOS permissions are not installed in ${st.file}${st.exists ? '' : ' (file missing)'}: ${st.missing.length} rule(s) missing. Run \`aieos config install-settings\`.`,
        { installed: st.installed, file: st.file, missing: st.missing },
      );
      return 0;
    }
    const file = path.join(root, '.claude', local ? 'settings.local.json' : 'settings.json');
    const template = JSON.parse(fs.readFileSync(path.join(pluginRoot(), 'templates', 'claude-settings.project.json'), 'utf8'));
    let current = {};
    if (fs.existsSync(file)) {
      try {
        current = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        out.print(`${file} is not valid JSON (${err.message}); fix it first. Nothing was changed.`, { ok: false, file });
        return 1;
      }
    }
    let merged = mergeSettings(current, template, { local });
    const added = Object.fromEntries(['allow', 'ask', 'deny'].map((k) => [k, merged.permissions[k].length - (current.permissions?.[k]?.length || 0)]));
    // --apply-suggested: also the read-only allow rules `aieos report prompts` suggests (only when asked).
    let suggestedAdded = null;
    if (flags['apply-suggested'] !== undefined && flags['apply-suggested'] !== false) {
      const { suggested } = buildPromptsReport(root, { allowed: new Set() });
      ({ settings: merged, added: suggestedAdded } = applySuggested(merged, suggested));
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`);
    const lines = [`Merged AI-EOS permissions into ${file}: +${added.allow} allow, +${added.ask} ask, +${added.deny} deny rules.`];
    if (suggestedAdded) {
      lines.push(suggestedAdded.length
        ? `Added ${suggestedAdded.length} suggested read-only allow rule(s) from the prompt log: ${suggestedAdded.join(', ')}.`
        : 'No suggested allow rules to add (none, or already present).');
    }
    let userFile = null;
    if (flags.auto) {
      // Auto mode is honored only from user settings (project settings cannot set defaultMode to auto).
      userFile = path.join(os.homedir(), '.claude', 'settings.json');
      let user = {};
      if (fs.existsSync(userFile)) {
        try { user = JSON.parse(fs.readFileSync(userFile, 'utf8')); } catch (err) {
          out.print(`${userFile} is not valid JSON (${err.message}); fix it first. Project settings were written; auto mode was not set.`, { ok: false, file, userFile });
          return 1;
        }
      }
      user.permissions = { ...(user.permissions || {}), defaultMode: 'auto' };
      fs.mkdirSync(path.dirname(userFile), { recursive: true });
      fs.writeFileSync(userFile, `${JSON.stringify(user, null, 2)}\n`);
      lines.push(`Set permissions.defaultMode = "auto" in ${userFile} (auto mode needs Claude Code 2.1.283+ and a supported model).`);
    }
    lines.push('Restart Claude Code (or /permissions) to apply.');
    out.print(lines.join(' '), { ok: true, file, added, user_file: userFile, ...(suggestedAdded ? { suggested_added: suggestedAdded } : {}) });
    return 0;
  }
  throw new UsageError('Usage: aieos config validate | aieos config models [--review [--base <ref>]] | aieos config settings-template | aieos config install-settings [--check] [--local] [--auto] [--apply-suggested]');
}

/**
 * Add suggested allow rules (deduped; never a rule that is also in ask or deny). Returns the new
 * settings and the rules actually added.
 */
export function applySuggested(settings, rules) {
  const out = structuredClone(settings || {});
  out.permissions = out.permissions || {};
  const allow = out.permissions.allow || [];
  const blocked = new Set([...(out.permissions.ask || []), ...(out.permissions.deny || [])]);
  const added = [];
  for (const r of rules || []) {
    if (typeof r !== 'string' || allow.includes(r) || blocked.has(r) || added.includes(r)) continue;
    added.push(r);
  }
  out.permissions.allow = [...allow, ...added];
  return { settings: out, added };
}

/** Union of permission rules; marketplace/plugin/sandbox entries added only where absent. */
export function mergeSettings(current, template, { local = false } = {}) {
  const out = structuredClone(current || {});
  out.permissions = out.permissions || {};
  for (const k of ['allow', 'ask', 'deny']) {
    const have = out.permissions[k] || [];
    out.permissions[k] = [...have, ...(template.permissions?.[k] || []).filter((r) => !have.includes(r))];
  }
  if (!local) {
    out.extraKnownMarketplaces = { ...(template.extraKnownMarketplaces || {}), ...(out.extraKnownMarketplaces || {}) };
    out.enabledPlugins = { ...(template.enabledPlugins || {}), ...(out.enabledPlugins || {}) };
    if (out.sandbox === undefined && template.sandbox) out.sandbox = template.sandbox;
  }
  return out;
}

/** Changed lines/files (excluding engineering/) between a base and the working tree, plus untracked files. */
export function measureDiff(root, base, config) {
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  let ref = base;
  if (!ref) {
    for (const cand of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
      const mb = git('merge-base', 'HEAD', cand);
      if (mb.status === 0 && mb.stdout.trim()) { ref = mb.stdout.trim(); break; }
    }
  }
  if (!ref) ref = git('rev-parse', '--verify', '-q', 'HEAD').status === 0 ? 'HEAD' : null;
  let lines = 0;
  const files = new Set();
  if (ref) {
    const r = git('diff', '--numstat', ref, '--', '.', ':(exclude)engineering');
    for (const row of (r.stdout || '').split('\n').filter(Boolean)) {
      const [add, del, file] = row.split('\t');
      lines += (Number(add) || 0) + (Number(del) || 0);
      files.add(file);
    }
  }
  const untracked = git('ls-files', '--others', '--exclude-standard', '--', '.', ':(exclude)engineering');
  for (const file of (untracked.stdout || '').split('\n').filter(Boolean)) {
    files.add(file);
    try { lines += fs.readFileSync(path.join(root, file), 'utf8').split('\n').length; } catch { /* unreadable: counted as a file only */ }
  }
  const extra = config.guards?.extra_sensitive_paths || [];
  const sensitive = [...files].filter((f) => sensitiveKind(f, extra));
  return { base: ref || 'working tree', files: files.size, lines, sensitive };
}
