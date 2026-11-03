// `aieos notify detect [--write] [--json]` and `aieos notify test [--json]` (1.9.1).
import { loadConfig } from '../lib/config.mjs';
import { RuleError, UsageError } from '../lib/errors.mjs';
import { updateJson } from '../lib/io.mjs';
import { detectChannels, newChannels, notifySettings, sendTest } from '../lib/notify.mjs';
import { hasWorkspace, workspace } from '../lib/paths.mjs';
import { validateWith } from '../lib/schema.mjs';

const describe = (c) => (c.type === 'webhook' ? `webhook (${c.url_env})` : c.type);

export async function run({ root, args, flags, out }) {
  const [sub] = args;
  if (sub === 'detect') {
    const { config } = loadConfig(root);
    const { channels: detected, notes } = detectChannels();
    const existing = Array.isArray(config.notify?.channels) ? config.notify.channels : [];
    const toAdd = newChannels(existing, detected);
    let written = false;
    if (flags.write && toAdd.length) {
      if (!hasWorkspace(root)) throw new RuleError('No AI-EOS workspace here: run `aieos init` first (notify detect --write edits engineering/ai-eos.config.json).');
      const next = { schema_version: 1, notify: { channels: [...existing, ...toAdd] } };
      const errors = validateWith('config', next);
      if (errors.length) throw new RuleError(`Detected channels are invalid: ${errors.join('; ')}`);
      // Re-read under the lock so a concurrent edit is merged, never overwritten; existing channels stay as they are.
      updateJson(workspace(root).config, { schema_version: 1 }, (cfg) => {
        cfg.notify = cfg.notify && typeof cfg.notify === 'object' ? cfg.notify : {};
        const current = Array.isArray(cfg.notify.channels) ? cfg.notify.channels : [];
        cfg.notify.channels = [...current, ...newChannels(current, toAdd)];
      });
      written = true;
    }
    const lines = [
      detected.length ? `Detected: ${detected.map(describe).join(', ')}.` : 'No notification channel could be detected.',
      ...notes.map((n) => `  - ${n}`),
      existing.length ? `Already configured: ${existing.map(describe).join(', ')}.` : 'No channel is configured yet.',
    ];
    if (written) lines.push(`Added to notify.channels: ${toAdd.map(describe).join(', ')}.`);
    else if (flags.write) lines.push(toAdd.length ? '' : 'Nothing to add (already configured).');
    else if (toAdd.length) lines.push('Run `aieos notify detect --write` to add them.');
    if (!detected.length && !existing.length) {
      lines.push(`To add one yourself: a command channel ({ "type": "command", "run": "<ntfy|mail|Slack CLI>" }, the payload arrives as JSON on stdin) or a webhook (export ${'AIEOS_NOTIFY_WEBHOOK'}=<https URL>, then re-run).`);
    }
    out.print(lines.filter(Boolean).join('\n'), {
      ok: true, detected, notes, existing: existing.length, to_add: toAdd, written,
      configured: [...existing, ...(written ? toAdd : [])].length,
    });
    return 0;
  }
  if (sub === 'test') {
    const { config } = loadConfig(root);
    const settings = notifySettings(config);
    if (!settings) {
      out.print('No notification channel is configured (notify.channels is empty). Run `aieos notify detect --write`.', { ok: false, channels: 0, results: [] });
      return 1;
    }
    const results = await sendTest(root, settings.channels);
    const ok = results.length > 0 && results.every((r) => r.status === 'sent');
    out.print(
      [`Test notification through ${results.length} channel(s):`, ...results.map((r) => `  ${r.type} #${r.channel}: ${r.status}${r.detail ? ` (${r.detail})` : ''}`)].join('\n'),
      { ok, channels: results.length, results: results.map((r) => ({ channel: r.channel, type: r.type, status: r.status, detail: r.detail })) },
    );
    return ok ? 0 : 1;
  }
  throw new UsageError('Usage: aieos notify detect [--write] [--json] | aieos notify test [--json]');
}
