// Failure signatures of check output (1.11.0 interface; implemented by the baselines workstream): which tests and
// files failed, and a stable hash that ignores timings, timestamps and temp paths.
export function failureSignature(output, { command = '' } = {}) {
  void output;
  void command;
  return { runner: 'generic', tests: [], files: [], excerpt: [], hash: null };
}
