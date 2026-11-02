// Every feature's inbox (1.9.0, item 9): the open decisions of the main checkout and of each registered worktree
// (`aieos inbox --all-features`, the prompt hook's reply-code hint). Separate from lib/inbox.mjs because
// worktree.mjs pulls in init.mjs and state.mjs, which the inbox (loaded by state's own import chain) must not.
import fs from 'node:fs';
import path from 'node:path';
import { loadInbox } from './inbox.mjs';
import { loadRegistry, mainRootOf, readPointer, realAbs } from './worktree.mjs';

const sameDir = (a, b) => {
  try { return realAbs(a) === realAbs(b); } catch { return path.resolve(a) === path.resolve(b); }
};

/**
 * The inboxes of every checkout of this project: the main checkout (`main`) and each registered worktree
 * (`worktrees.json`), this checkout first and marked `self`. A worktree that is gone or unreadable is left out.
 * Outside git (or without a registry) only this checkout. [{ name, path, self, items }].
 */
export function featureInboxes(root) {
  const selfName = readPointer(root)?.name ?? 'main';
  const out = [{ name: selfName, path: root, self: true, items: loadInbox(root).items }];
  let mainRoot = null;
  try { mainRoot = mainRootOf(root); } catch { return out; }
  const others = [];
  if (!sameDir(mainRoot, root)) others.push({ name: 'main', path: mainRoot });
  for (const w of loadRegistry(mainRoot).worktrees) {
    if (!sameDir(w.path, root) && fs.existsSync(w.path)) others.push({ name: w.name, path: w.path });
  }
  for (const o of others) out.push({ ...o, self: false, items: loadInbox(o.path).items });
  return out;
}

/** Another checkout's open item carrying this reply code: { feature, path, item } or null. */
export function findCodeElsewhere(root, code) {
  const typed = String(code ?? '').toUpperCase();
  if (!typed) return null;
  try {
    for (const f of featureInboxes(root)) {
      if (f.self) continue;
      const item = f.items.find((i) => i.status === 'open' && i.reply?.code?.toUpperCase() === typed);
      if (item) return { feature: f.name, path: f.path, item };
    }
  } catch { /* best effort */ }
  return null;
}
