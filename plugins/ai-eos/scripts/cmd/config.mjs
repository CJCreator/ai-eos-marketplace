import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { agentModels, BY_COMPLEXITY } from '../lib/models.mjs';
import { UsageError } from '../lib/errors.mjs';
import { pluginRoot } from '../lib/paths.mjs';

export async function run({ root, args, out }) {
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
    const local = args.includes('--local');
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
    const merged = mergeSettings(current, template, { local });
    const added = Object.fromEntries(['allow', 'ask', 'deny'].map((k) => [k, merged.permissions[k].length - (current.permissions?.[k]?.length || 0)]));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(merged, null, 2)}\n`);
    out.print(
      `Merged AI-EOS permissions into ${file}: +${added.allow} allow, +${added.ask} ask, +${added.deny} deny rules. ` +
      'Restart Claude Code (or /permissions) to apply.',
      { ok: true, file, added },
    );
    return 0;
  }
  throw new UsageError('Usage: aieos config validate | aieos config models | aieos config settings-template | aieos config install-settings [--local]');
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
