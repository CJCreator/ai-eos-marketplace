// Attribution of a non-PASS run (1.12.0 interface; implemented by the attribution workstream). attributionOf returns
// one of 'real' | 'concurrent' | 'environment' | 'flaky' for a failing evidence record, or null for a PASS.
export function attributionOf(evidence) {
  if (!evidence || evidence.verdict === 'PASS') return null;
  if (evidence.attribution) return evidence.attribution;
  return evidence.concurrent ? 'concurrent' : 'real';
}
