import { renderItems } from '../src/frontend/render.js';

async function refresh() {
  const res = await fetch('/api/items');
  const { items } = await res.json();
  document.getElementById('items').innerHTML = renderItems(items);
}

document.getElementById('new-item').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('title');
  await fetch('/api/items', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: input.value }),
  });
  input.value = '';
  await refresh();
});

refresh();
