// Scoped test selection (1.12.0 interface; implemented by the scoped-tests workstream). testsFor maps the changed
// files of a check's tasks to the test files that cover them. Until implemented it maps nothing, which makes every
// scoped request fall back to the full command.
export function testsFor(root, check, changed, { exists = () => true } = {}) {
  void root; void check; void exists;
  return { tests: [], covers: [], uncovered: [...changed], mapped_by: null };
}
