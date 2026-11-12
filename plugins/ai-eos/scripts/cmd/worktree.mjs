// `aieos worktree new|list|remove`: one AI-EOS workflow per git worktree (several features at once).
import { UsageError } from '../lib/errors.mjs';
import { createWorktree, listWorktrees, removeWorktree } from '../lib/worktree.mjs';
import { fmt as fmtDuration } from '../lib/timing.mjs';

const USAGE = 'Usage: aieos worktree new <name> [--base <ref>] [--json] · aieos worktree list [--json] · aieos worktree remove <name> [--force] [--json]';

function pct(v) {
  return Number.isFinite(v) ? `${Math.round(v)}%` : '—';
}

export async function run({ root, args, flags, out }) {
  const [sub, name, ...rest] = args;
  if (sub === 'new') {
    if (!name || rest.length) throw new UsageError(USAGE);
    if (flags.base === true) throw new UsageError('--base needs a ref');
    const r = await createWorktree(root, name, { base: flags.base });
    out.print(
      [
        `Worktree ${r.name} created at ${r.path}`,
        `  branch ${r.branch} from ${r.base.slice(0, 12)} · workflow ${r.workflow_id} (DRAFT)`,
        r.copied.length ? `  copied from the main checkout: ${r.copied.join(', ')}` : null,
        `Start a session there: ${r.start}`,
        `When it is COMPLETED: \`aieos archive\` there, commit, merge ${r.branch}, then \`aieos worktree remove ${r.name}\` here.`,
      ].filter(Boolean).join('\n'),
      { ok: true, ...r },
    );
    return 0;
  }
  if (sub === 'list' || sub === undefined) {
    if (name) throw new UsageError(USAGE);
    const r = listWorktrees(root);
    const lines = r.worktrees.map((w) => {
      const eta = Number.isFinite(w.eta_ms) && w.eta_ms > 0 ? ` · ~${fmtDuration(w.eta_ms)} left` : '';
      const what = w.status === 'active' ? `${w.state ?? '?'} ${pct(w.percent)}${eta}` : w.status === 'archived' ? `archived ${w.state ?? ''} (${w.archived.dir})` : w.status;
      return `${w.self ? '*' : ' '} ${w.name.padEnd(16)} ${w.branch.padEnd(24)} ${what}${w.merged ? ' · merged' : ''}  ${w.path}`;
    });
    const dirty = r.worktrees.filter((w) => w.live_workspace_files?.length);
    if (dirty.length) lines.push(`WARNING: ${dirty.map((w) => `${w.branch} changes ${w.live_workspace_files.length} live workspace file(s) (engineering/.ai-eos)`).join('; ')}. Merging it with another branch collides on EV-0001, F-001, state.json... Run \`aieos archive\` in the worktree and commit the base restore first.`);
    out.print(lines.length ? lines.join('\n') : 'No worktrees registered. Create one with `aieos worktree new <name>`.', { ok: true, ...r });
    return 0;
  }
  if (sub === 'remove') {
    if (!name || rest.length) throw new UsageError(USAGE);
    const r = removeWorktree(root, name, { force: Boolean(flags.force) });
    out.print(`Worktree ${r.name} ${r.removed ? 'removed' : 'unregistered (it was already gone)'}; branch ${r.branch} kept.`, { ok: true, ...r });
    return 0;
  }
  throw new UsageError(USAGE);
}
