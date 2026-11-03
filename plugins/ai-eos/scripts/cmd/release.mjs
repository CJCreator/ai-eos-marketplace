import { approvalStatus } from '../lib/approvals.mjs';
import { UsageError } from '../lib/errors.mjs';
import { markDeployed, markValidated, prepareRelease } from '../lib/release.mjs';
import { loadState } from '../lib/state.mjs';

export async function run({ root, args, flags, out }) {
  const [sub = 'status'] = args;
  if (sub === 'status') {
    const state = loadState(root);
    const approval = approvalStatus(root, 'release');
    out.print(`Release ${state.release.status}${state.release.version ? ` ${state.release.version}` : ''}; approval: ${approval.valid ? 'valid' : approval.reason}`, { release: state.release, approval });
    return 0;
  }
  if (sub === 'prepare') {
    const { version } = prepareRelease(root, flags.version === true ? '' : flags.version);
    out.print(`Release ${version} prepared and AWAITING_APPROVAL. The developer must review engineering/release-notes.md and type /ai-eos:decide approve release.`, { ok: true, version });
    return 0;
  }
  if (sub === 'mark-deployed') {
    const release = markDeployed(root);
    out.print(`Release ${release.version} recorded as DEPLOYED`, { ok: true, release });
    return 0;
  }
  if (sub === 'mark-validated') {
    const release = markValidated(root);
    out.print(`Release ${release.version} VALIDATED by post-deployment checks`, { ok: true, release });
    return 0;
  }
  throw new UsageError('Usage: aieos release status | prepare --version <semver> | mark-deployed | mark-validated');
}
