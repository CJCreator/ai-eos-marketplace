import assert from 'node:assert/strict';
import { test } from 'node:test';
import { escapeHtml, renderItems } from '../src/frontend/render.js';

test('renderItems shows an empty state', () => {
  assert.match(renderItems([]), /No tasks yet/);
});

test('renderItems escapes titles', () => {
  const html = renderItems([{ id: 1, title: '<script>x</script>', done: false }]);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('escapeHtml escapes quotes', () => {
  assert.equal(escapeHtml(`"'`), '&quot;&#39;');
});
