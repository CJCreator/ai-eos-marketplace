// Generated sections inside human-maintained Markdown files.
// Scripts only ever rewrite text between these markers; everything else is preserved.
import { appendText, atomicWrite, readText, withLock } from './io.mjs';

const begin = (name) => `<!-- ai-eos:begin ${name} -->`;
const end = (name) => `<!-- ai-eos:end ${name} -->`;

export function upsertSection(text, name, content, { heading } = {}) {
  const b = begin(name);
  const e = end(name);
  const block = `${b}\n${content.trim()}\n${e}`;
  const start = text.indexOf(b);
  const stop = text.indexOf(e);
  if (start !== -1 && stop > start) {
    return text.slice(0, start) + block + text.slice(stop + e.length);
  }
  const prefix = text.endsWith('\n') || text === '' ? text : text + '\n';
  return `${prefix}\n${heading ? `${heading}\n\n` : ''}${block}\n`;
}

export function readSection(text, name) {
  const b = begin(name);
  const e = end(name);
  const start = text.indexOf(b);
  const stop = text.indexOf(e);
  if (start === -1 || stop <= start) return null;
  return text.slice(start + b.length, stop).trim();
}

/** Rewrite one generated section of a Markdown file, creating the file if needed. */
export function writeSection(file, name, content, opts) {
  const text = readText(file, '') ?? '';
  const next = upsertSection(text, name, content, opts);
  if (next !== text) atomicWrite(file, next);
}

/** Append-only log entry (recovery-log.md, decisions.md). */
export function appendEntry(file, markdown) {
  withLock(`${file}.lock`, () => appendText(file, `\n${markdown.trim()}\n`));
}

/** Escape a value for a Markdown table cell. */
export function cell(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 300);
}

export function table(headers, rows) {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `|${headers.map(() => '---').join('|')}|`;
  const body = rows.map((r) => `| ${r.map(cell).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}
