import fs from 'node:fs';

const TEMPLATE = fs.readFileSync(new URL('./app.html', import.meta.url), 'utf8');

/** The single-page viewer (inline CSS/JS, no external requests). */
export function appHtml(token) {
  return TEMPLATE.replace('__TOKEN__', token);
}
