// Orchestrator run state (1.11.0 interface; implemented by the hooks workstream): which command, flags and
// stage/step the main session is in, written at each section boundary so a compacted or resumed session can
// reload the right procedure. File: engineering/.ai-eos/run.json.
export function readRunState(root) {
  void root;
  return null;
}

export function writeRunState(root, patch) {
  void root;
  void patch;
  return null;
}
