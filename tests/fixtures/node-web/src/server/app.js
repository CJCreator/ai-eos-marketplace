import { createStore } from './store.js';

const MAX_TITLE = 120;

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10_000) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export function validateTitle(title) {
  if (typeof title !== 'string') return 'title must be a string';
  const trimmed = title.trim();
  if (!trimmed) return 'title is required';
  if (trimmed.length > MAX_TITLE) return `title must be at most ${MAX_TITLE} characters`;
  return null;
}

export function createApp({ store = createStore() } = {}) {
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/api/items') {
        return send(res, 200, { items: store.list() });
      }
      if (req.method === 'POST' && url.pathname === '/api/items') {
        let payload;
        try {
          payload = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return send(res, 400, { error: 'invalid JSON' });
        }
        const problem = validateTitle(payload.title);
        if (problem) return send(res, 400, { error: problem });
        return send(res, 201, { item: store.create(payload.title.trim()) });
      }
      const match = /^\/api\/items\/(\d+)$/.exec(url.pathname);
      if (req.method === 'DELETE' && match) {
        // TODO: deletion is not implemented yet (tracked as a known gap).
        return send(res, 501, { error: 'not implemented' });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 500, { error: 'internal error' });
    }
  };
}
