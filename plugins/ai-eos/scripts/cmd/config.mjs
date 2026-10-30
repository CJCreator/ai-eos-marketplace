import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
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
  throw new UsageError('Usage: aieos config validate | aieos config settings-template');
}
