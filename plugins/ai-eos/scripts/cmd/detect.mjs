import { detect, renderDetect } from '../lib/detect.mjs';
import { writeSection } from '../lib/markers.mjs';
import { hasWorkspace, workspace } from '../lib/paths.mjs';

export async function run({ root, out }) {
  const result = detect(root);
  if (hasWorkspace(root)) writeSection(workspace(root).md('repo-analysis.md'), 'detect', renderDetect(result));
  out.print(renderDetect(result), result);
  return 0;
}
