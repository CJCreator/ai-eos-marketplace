// Run the Claude Code CLI with an argument array that is never re-split by a shell.
// On Windows `claude` is usually a real .exe (native installer): spawn it directly. An npm
// `.cmd` shim needs cmd.exe, so each argument is quoted explicitly in that case.
import { spawnSync } from 'node:child_process';

let resolved;
export function claudeBinary() {
  if (resolved !== undefined) return resolved;
  if (process.platform !== 'win32') return (resolved = { file: 'claude', shell: false });
  const where = spawnSync('where.exe', ['claude'], { encoding: 'utf8' });
  const candidates = (where.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const exe = candidates.find((c) => /\.exe$/i.test(c));
  if (exe) return (resolved = { file: exe, shell: false });
  const cmd = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
  return (resolved = cmd ? { file: cmd, shell: true } : null);
}

const quoteCmd = (a) => `"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;

export function claudeAvailable() {
  const bin = claudeBinary();
  if (!bin) return false;
  return runClaude(['--version']).status === 0;
}

export function runClaude(args, opts = {}) {
  const bin = claudeBinary();
  if (!bin) return { status: null, stdout: '', stderr: 'claude CLI not found', error: new Error('claude not found') };
  if (bin.shell) {
    return spawnSync([quoteCmd(bin.file), ...args.map(quoteCmd)].join(' '), { encoding: 'utf8', input: '', ...opts, shell: true });
  }
  return spawnSync(bin.file, args, { encoding: 'utf8', input: '', ...opts, shell: false });
}
