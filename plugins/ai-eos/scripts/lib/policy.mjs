// Guard policy: pure decision functions used by the PreToolUse hooks.
// Decisions: 'deny' | 'ask' | 'allow' | null (no opinion: Claude Code's own permissions apply).
// Hooks emit 'allow' only for an exact invocation of this plugin's own aieos engine with a
// read-only or engine subcommand; everything else is escalated (ask/deny) or left to the
// user's permission settings. These are guardrails, not a security boundary.
//
// Since 1.9.0 the code lives in lib/policy/: paths.mjs (path classification, Write/Edit/Read decisions),
// commands.mjs (ask categories, evaluateCommand), git.mjs (git rules), aieos.mjs (engine invocation
// detection and the aieos subcommand tables) and args.mjs (shared word helpers). This module
// re-exports the public surface unchanged.
export {
  actorOf, ENGINE_PROTECTED, fragmentIdOf, globTouchesSecrets, inPlan, isEngineProtected, isOwnFragment, isSecretPath,
  isVcsInternal, NOCASE, ownsSensitiveKind, PLAN_ACTIVE, PLAN_DEFINITION_FILES, readDecision, SECRET_EXCEPTIONS, SECRET_PATHS,
  sensitiveKind, writeDecision,
} from './policy/paths.mjs';
export { ASK_CATEGORIES, coarseTag, dependencyInfo, evaluateCommand, isRootish, shellWriteTargets } from './policy/commands.mjs';
export { mcpDecision } from './policy/mcp.mjs';
