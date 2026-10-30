// In-memory task store. Not persistent; replaced by a database in a later milestone.
export function createStore(seed = []) {
  const items = new Map();
  let nextId = 1;
  for (const item of seed) {
    items.set(nextId, { id: nextId, title: item.title, done: Boolean(item.done) });
    nextId += 1;
  }
  return {
    list() {
      return [...items.values()];
    },
    create(title) {
      const item = { id: nextId, title, done: false };
      items.set(nextId, item);
      nextId += 1;
      return item;
    },
    get(id) {
      return items.get(id) || null;
    },
    remove(id) {
      return items.delete(id);
    },
  };
}
