// Pure rendering helpers shared by the browser app and the unit tests.
export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderItems(items) {
  if (!items.length) return '<p class="empty">No tasks yet.</p>';
  const rows = items
    .map((item) => `<li class="${item.done ? 'done' : 'open'}" data-id="${item.id}">${escapeHtml(item.title)}</li>`)
    .join('');
  return `<ul class="items">${rows}</ul>`;
}
