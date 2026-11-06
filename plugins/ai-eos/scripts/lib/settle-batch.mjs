// Asynchronous settle batches (1.12.0 interface; implemented by the async-settle workstream). A batch is one detached
// `tasks settle` run that verifies REPORTED tasks while the orchestrator dispatches. activeBatch(root) returns the
// running batch ({ id, status, tasks }) or null.
export function activeBatch(root) {
  void root;
  return null;
}
