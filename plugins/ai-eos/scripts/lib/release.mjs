// Release state transitions. Deployment itself is gated by the PreToolUse hook.
import { approvalStatus } from './approvals.mjs';
import { buildCatalog, latestByCheck, listEvidence } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { RuleError } from './errors.mjs';
import { evaluateGate } from './gate.mjs';
import { writeSection } from './markers.mjs';
import { workspace } from './paths.mjs';
import { renderApprovalSection } from './preconditions.mjs';
import { loadState, setReleaseStatus } from './state.mjs';

const SEMVER = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function renderReadiness(root, gate) {
  const body = [
    `Evaluated ${new Date().toISOString()}: **${gate.ok ? 'READY' : 'NOT READY'}**`,
    '',
    ...(gate.unmet.length ? ['Unmet conditions:', ...gate.unmet.map((u) => `- ${u}`)] : ['All completion and release gates pass.']),
    ...(gate.notes.length ? ['', 'Notes:', ...gate.notes.map((n) => `- ${n}`)] : []),
  ].join('\n');
  writeSection(workspace(root).md('release-notes.md'), 'readiness', body);
}

export function prepareRelease(root, version) {
  if (!version || !SEMVER.test(version)) throw new RuleError('--version <semver> is required (e.g. 1.4.0)');
  const gate = evaluateGate(root, { forRelease: true });
  renderReadiness(root, gate);
  if (!gate.ok) throw new RuleError('Release is not ready', gate.unmet);
  setReleaseStatus(root, 'AWAITING_APPROVAL', { version });
  renderApprovalSection(root, 'release');
  return { version, gate };
}

export function markDeployed(root) {
  const state = loadState(root);
  const approval = approvalStatus(root, 'release');
  if (state.release.status !== 'APPROVED' || !approval.valid) {
    throw new RuleError(`Release is ${state.release.status} and approval is ${approval.valid ? 'valid' : `invalid (${approval.reason})`}; cannot record a deployment`);
  }
  return setReleaseStatus(root, 'DEPLOYED');
}

export function markValidated(root) {
  const state = loadState(root);
  if (state.release.status !== 'DEPLOYED') throw new RuleError(`Release is ${state.release.status}, not DEPLOYED`);
  const { config } = loadConfig(root);
  const ids = config.deploy.post_deploy_checks;
  if (!ids.length) throw new RuleError('No deploy.post_deploy_checks configured in ai-eos.config.json');
  const catalog = buildCatalog(root);
  const latest = latestByCheck(listEvidence(root));
  const deployedAt = state.release.updated_at;
  const unmet = [];
  for (const id of ids) {
    if (!catalog.has(id)) unmet.push(`${id} is not defined`);
    const e = latest.get(id);
    if (!e) unmet.push(`${id} has not run`);
    else if (e.verdict !== 'PASS') unmet.push(`${id} is ${e.verdict} (${e.evidence_id})`);
    else if (deployedAt && e.started_at < deployedAt) unmet.push(`${id} PASS ${e.evidence_id} predates the deployment`);
  }
  if (unmet.length) throw new RuleError('Post-deployment validation incomplete', unmet);
  return setReleaseStatus(root, 'VALIDATED');
}
