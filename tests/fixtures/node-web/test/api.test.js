import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { createApp, validateTitle } from '../src/server/app.js';
import { createStore } from '../src/server/store.js';

let server;
let base;

before(async () => {
  server = http.createServer(createApp({ store: createStore([{ title: 'seed task' }]) }));
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

test('GET /api/items lists items', async () => {
  const res = await fetch(`${base}/api/items`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].title, 'seed task');
});

test('POST /api/items creates a trimmed item', async () => {
  const res = await fetch(`${base}/api/items`, { method: 'POST', body: JSON.stringify({ title: '  write docs ' }) });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).item.title, 'write docs');
});

test('POST /api/items rejects an empty title', async () => {
  const res = await fetch(`${base}/api/items`, { method: 'POST', body: JSON.stringify({ title: '   ' }) });
  assert.equal(res.status, 400);
});

test('validateTitle enforces the length limit', () => {
  assert.equal(validateTitle('x'.repeat(120)), null);
  assert.match(validateTitle('x'.repeat(121)), /at most 120/);
});
