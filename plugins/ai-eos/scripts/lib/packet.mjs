// Render the task packet the orchestrator hands to an implementation agent.
import fs from 'node:fs';
import path from 'node:path';
import { aieosScript, pluginRoot } from './paths.mjs';

const bullets = (list, empty = '_none_') => (list?.length ? list.map((x) => `- ${x}`).join('\n') : empty);

export function renderPacket(root, task) {
  const template = fs.readFileSync(path.join(pluginRoot(), 'templates', 'task-packet.md'), 'utf8');
  const example = {
    task_id: task.task_id,
    agent: task.agent,
    status: 'completed',
    requirements_addressed: task.requirement_ids,
    files_inspected: [],
    files_created: [],
    files_modified: [],
    implementation_summary: '<what you changed and why>',
    tests_executed: [{ name: '<test name>', command: '<exact command>', result: 'passed', output_excerpt: '<summary line>' }],
    tests_proposed: [],
    evidence: ['<path:line or command output reference>'],
    blockers: [],
    risks: [],
    handoff: '<what the next agent or reviewer must know>',
  };
  const values = {
    task_id: task.task_id,
    agent: task.agent,
    title: task.title,
    root,
    aieos: aieosScript(),
    description: task.description,
    requirement_ids: task.requirement_ids.join(', '),
    priority: task.priority,
    complexity: task.complexity,
    permission_level: task.permission_level || 'P1',
    depends_on: task.depends_on.join(', ') || 'none',
    files_owned: bullets(task.files_owned.map((g) => `\`${g}\``)),
    files_deleted: task.files_deleted?.length ? task.files_deleted.map((g) => `\`${g}\``).join(', ') : 'none (any deletion stops you for the developer\'s confirmation)',
    files_read: task.files_read?.length ? task.files_read.map((f) => `\`${f}\``).join(', ') : 'as needed',
    acceptance_criteria: bullets(task.acceptance_criteria),
    validation: task.validation?.length
      ? task.validation.map((v) => `- ${v.check_id} (${v.category}) — ${v.name}: \`${v.command}\``).join('\n')
      : `_No validation commands. Waiver: ${task.validation_waiver}_`,
    expected_outputs: bullets(task.expected_outputs),
    report_example: JSON.stringify(example, null, 2),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (m, key) => (key in values ? String(values[key]) : m));
}
