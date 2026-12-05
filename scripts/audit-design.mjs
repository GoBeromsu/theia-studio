#!/usr/bin/env node
// Inventory by default; --check compares the exact reviewed pixels against a versioned exception list.
// A four-pixel clip handle is not a four-pixel panel gap.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declarations } from './check-editor-css.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const definitions = new Set(['design-system.css', 'tokens.css', 'tailwind.css']);
const property = /^(?:gap|row-gap|column-gap|padding(?:-(?:left|right|top|bottom|block|inline))?|border-radius|font-size)$/;
const literal = /(?:^|\s)\d+(?:\.\d+)?px(?:\s|$)/;
export function candidates(file, css) {
  return declarations(css).filter(d => property.test(d.prop) && literal.test(d.value)).map(({selector, prop, value, line}) => ({file, line, selector, prop, value}));
}
// Ignore line numbers: moving a declaration is harmless; changing its role, value or count is not.
export function verifyReviewed(entries, approved) {
  if (!Array.isArray(approved)) throw new Error('Pixel exceptions must be an array');
  const key = row => JSON.stringify([row.file, row.selector, row.prop, row.value]);
  const label = row => `${row.file}${row.line ? ':' + row.line : ''} ${row.selector} { ${row.prop}: ${row.value} }`;
  const remaining = new Map(), errors = [];
  for (const row of approved) {
    const k = key(row);
    if (!row.reason?.trim() || !Number.isInteger(row.count) || row.count < 1 || remaining.has(k)) {
      errors.push(`Invalid or duplicate pixel exception: ${label(row)}`); continue;
    }
    remaining.set(k, { row, count: row.count });
  }
  for (const row of entries) {
    const hit = remaining.get(key(row));
    if (!hit || hit.count < 1) errors.push(`Unreviewed pixel: ${label(row)}`);
    else hit.count--;
  }
  for (const { row, count } of remaining.values()) if (count) errors.push(`Stale pixel exception (${count}): ${label(row)}`);
  return errors;
}
function scan(dir) {
  return readdirSync(dir, {withFileTypes: true}).flatMap(e => {
    const target = join(dir, e.name);
    if (e.isDirectory()) return scan(target);
    if (!e.name.endsWith('.css') || definitions.has(e.name)) return [];
    return candidates(relative(root, target).replaceAll('\\', '/'), readFileSync(target, 'utf8'));
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const entries = ['apps/web/src','apps/web/features'].flatMap(d => scan(join(root, d)));
  if (process.argv.includes('--check')) {
    const approved = JSON.parse(readFileSync(join(root, 'docs/design-system/pixel-exceptions.json'), 'utf8'));
    const errors = verifyReviewed(entries, approved);
    if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
    else console.log(`design pixels: ${entries.length} reviewed declarations, zero new or stale exceptions.`);
  } else if (process.argv.includes('--json')) console.log(JSON.stringify(entries, null, 2));
  else {
    console.log(`${entries.length} CSS declarations to review (literal px in spacing, radius or type). Not ${entries.length} defects.\n`);
    const files = new Map();
    for (const e of entries) files.set(e.file, (files.get(e.file) ?? 0) + 1);
    for (const [file, count] of [...files].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))) console.log(`${String(count).padStart(4)}  ${file}`);
    if (process.argv.includes('--all')) for (const e of entries) console.log(`${e.file}:${e.line}  ${e.selector}  ${e.prop}: ${e.value}`);
    else console.log('\nUse --all for file:line entries, or --json for structured output. Keep picture coordinates, waveform geometry and data marks out of mechanical conversions.');
  }
}
