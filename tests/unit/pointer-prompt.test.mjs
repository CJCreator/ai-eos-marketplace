// Pointer prompts (packet_delivery): a dispatch hands the agent a short prompt (who it is, claim, task packet, the
// hard rules) instead of the whole ~3 KB packet. renderPacket stays unchanged and the packet stays in dispatch JSON.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { aieosScript } from '../../plugins/ai-eos/scripts/lib/paths.mjs';
import { dispatchPrompt, packetDelivery, renderPacket, renderPointerPrompt } from '../../plugins/ai-eos/scripts/lib/packet.mjs';
import { AIEOS, aieos, cleanup, decisionOf, hook, readJson, tempProject, write } from '../helpers/env.mjs';

const dirs = [];
after(() => dirs.forEach(cleanup));

const task = (extra = {}) => ({
  task_id: 'BE-001', requirement_ids: ['REQ-001'], title: 'Add the health endpoint', description: 'Implement GET /api/health.', agent: 'backend-engineer',
  priority: 'high', depends_on: [], files_owned: ['src/server/**', 'test/health.test.js'], acceptance_criteria: ['Returns 200'], expected_outputs: ['code'],
  complexity: 'S', status: 'PENDING', validation: [{ check_id: 'CHK-UNIT', name: 'unit', command: 'node --test', category: 'unit' }], ...extra,
});

describe('renderPointerPrompt', () => {
  const root = path.resolve('/repo-under-test');
  const prompt = renderPointerPrompt(root, task(), { config: {} });
  const lines = prompt.split('\n');

  test('is short: 6 to 10 lines, far smaller than the packet', () => {
    assert.ok(lines.length >= 5 && lines.length <= 10, `${lines.length} lines`);
    assert.ok(prompt.length < 1800, `${prompt.length} chars`);
    assert.ok(prompt.length < renderPacket(root, task()).length, 'smaller than the packet');
  });

  test('names the task, runs claim first and then the packet, with the exact engine path', () => {
    assert.match(lines[0], /^You are the backend-engineer agent for AI-EOS task BE-001 — Add the health endpoint/);
    const claim = `node "${aieosScript()}" claim BE-001`;
    const packet = `node "${aieosScript()}" task packet BE-001`;
    assert.ok(prompt.includes(`run exactly \`${claim}\``));
    assert.ok(prompt.includes(`run exactly \`${packet}\``));
    assert.ok(prompt.indexOf(claim) < prompt.indexOf(packet), 'claim comes first');
    assert.match(lines[1], /^First action/);
    assert.match(prompt, /stop and report status `blocked`/);
  });

  test('keeps the rules that must survive: file ownership, the JSON report, no deploy/secrets', () => {
    assert.match(prompt, /modify only your file ownership \(`src\/server\/\*\*`, `test\/health\.test\.js`\)/);
    assert.match(prompt, /ONE fenced `json` report block/);
    assert.match(prompt, /task_id, agent, status, requirements_addressed/);
    assert.match(prompt, /never read or print secrets/);
    assert.match(prompt, /do not deploy, publish, push or run destructive commands/);
  });

  test('a long ownership list is cut with a pointer to the packet', () => {
    const many = Array.from({ length: 12 }, (_, i) => `src/m${i}/**`);
    const p = renderPointerPrompt(root, task({ files_owned: many }));
    assert.match(p, /`src\/m0\/\*\*`/);
    assert.ok(!p.includes('src/m8/**'));
    assert.match(p, /\(\+4 more in the packet\)/);
  });
});

describe('packet_delivery', () => {
  test('pointer by default (missing, null or unknown), inline only when asked', () => {
    assert.equal(packetDelivery(undefined), 'pointer');
    assert.equal(packetDelivery(null), 'pointer');
    assert.equal(packetDelivery({}), 'pointer');
    assert.equal(packetDelivery({ packet_delivery: 'bogus' }), 'pointer');
    assert.equal(packetDelivery({ packet_delivery: 'pointer' }), 'pointer');
    assert.equal(packetDelivery({ packet_delivery: 'inline' }), 'inline');
  });

  test('dispatchPrompt keeps the packet in the result and picks the prompt by delivery', () => {
    const root = path.resolve('/repo-under-test');
    const pointer = dispatchPrompt(root, task(), { config: {} });
    assert.equal(pointer.packet_delivery, 'pointer');
    assert.equal(pointer.packet, renderPacket(root, task()), 'renderPacket output is unchanged');
    assert.equal(pointer.prompt, renderPointerPrompt(root, task()));
    const inline = dispatchPrompt(root, task(), { config: { packet_delivery: 'inline' } });
    assert.equal(inline.packet_delivery, 'inline');
    assert.equal(inline.prompt, inline.packet);
    assert.equal(dispatchPrompt(root, task()).packet_delivery, 'pointer', 'no config at all');
  });
});

describe('the agent side of a pointer prompt works with the hooks', () => {
  test('claim as the first command binds the lock; task packet is allowed and prints the packet', () => {
    const dir = tempProject(null);
    dirs.push(dir);
    write(dir, 'engineering/ai-eos.config.json', { schema_version: 1, require_plan_approval: false });
    write(dir, 'engineering/.ai-eos/tasks.json', { schema_version: 1, plan_id: 'PLAN-001', tasks: [task()] });
    write(dir, 'engineering/.ai-eos/locks.json', {
      locks: [{ task_id: 'BE-001', agent: 'backend-engineer', agent_type: 'ai-eos:backend-engineer', files_owned: ['src/server/**'], acquired_at: new Date().toISOString(), agent_id: null, bound_at: null }],
    });
    const actor = { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-agent-1' };
    const bash = (command, who = actor) => hook('guard-bash', { cwd: dir, tool_name: 'Bash', tool_input: { command }, ...who });
    // Another instance of the right type cannot take it once the first has claimed it; the first claim is the very first command.
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim BE-001`)), 'allow');
    assert.equal(readJson(dir, 'engineering/.ai-eos/locks.json').locks[0].agent_id, 'be-agent-1');
    assert.equal(decisionOf(bash(`node "${AIEOS}" task packet BE-001`)), 'allow', 'subagents may read their packet');
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim BE-001`)), 'allow', 'the packet repeats the claim step: idempotent for the same agent');
    assert.equal(decisionOf(bash(`node "${AIEOS}" claim BE-001`, { agent_type: 'ai-eos:backend-engineer', agent_id: 'be-agent-2' })), 'deny');
    assert.equal(decisionOf(bash(`node "${AIEOS}" task done BE-001`)), 'deny', 'still orchestrator-only');
    // The CLI itself: plain output is the packet; --json carries it too.
    const out = aieos(dir, ['task', 'packet', 'BE-001']);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /# AI-EOS task assignment: BE-001/);
  });
});
