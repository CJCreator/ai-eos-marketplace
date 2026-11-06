// Actionable work of the current workflow (1.11.0 interface; implemented by the hooks workstream). The Stop hook
// uses it to decide whether a turn may end: what a turn ending now would leave undone.
export function actionableWork(root) {
  void root;
  return { dispatchable: [], settle: [], failing: [], blocked: [] };
}
