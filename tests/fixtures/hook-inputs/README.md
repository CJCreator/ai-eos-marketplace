# Hook input fixtures

Payload shapes were captured from Claude Code 2.1.314 on Windows (Spike S-1, 2026-10-30) with a probe
plugin that logged raw hook stdin. User-specific paths are replaced with `{{ROOT}}` and filled in by the tests.

Observed facts these fixtures encode:

- Tool calls inside a plugin subagent carry `agent_id` and `agent_type: "<plugin>:<agent>"`; main-session calls carry neither.
- `tool_input.file_path` is an absolute **backslash** path on Windows; `cwd` is a backslash path.
- `UserPromptExpansion` carries `expansion_type: "slash_command"`, `command_name: "<plugin>:<command>"`,
  `command_args`, `command_source: "plugin"`. It fired only for typed commands, never for model Skill-tool calls.
- `SubagentStop` carries `stop_hook_active`, `agent_transcript_path`, `last_assistant_message`.
- `Stop` carries `stop_hook_active` and `last_assistant_message`.
