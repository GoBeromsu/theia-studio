import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compile } from './design-contract.mjs';
import { checkOperationsCss } from './check-operations-css.mjs';
import { candidates, verifyReviewed } from './audit-design.mjs';

const doc = readFileSync(new URL('../DESIGN.md', import.meta.url), 'utf8');
test('the generated sheet is a reproducible projection, including all theme scopes', () => {
  assert.equal(compile(doc).css, readFileSync(new URL('../apps/web/src/design-system.css', import.meta.url), 'utf8'));
});
test('valid syntax with unreadable metadata still fails the design gate', () => {
  const invalid = doc.replace(/(dark:[\s\S]*?subtle:) "[^"]+"/, '$1 "{colors.dark.panel}"');
  assert.throws(() => compile(invalid), /contrast|minimum/i);
});
test('a missing mode-specific value and a dangling reference both fail', () => {
  assert.throws(() => compile(doc.replace(/(grey:[\s\S]*?)    focus: "[^"\n]+"\n/, '$1')), /grey.focus/);
  assert.throws(() => compile(doc.replace('{rounded.md}', '{rounded.unregistered}')), /rounded.unregistered/);
});
test('the nonblocking inventory lists raw spacing, not token uses or timeline geometry', () => {
  const rows = candidates('x.css', '.toolbar{padding:4px 8px;gap:var(--ui-space-1)}.clip{left:17px;width:440px}');
  assert.deepEqual(rows.map(({prop,value}) => [prop,value]), [['padding','4px 8px']]);
});
test('reviewed pixels are scoped to a file, selector, property, value and occurrence count', () => {
  const row = {file:'bay.css', line:8, selector:'.meter', prop:'gap', value:'1px'};
  const allow = [{...row, count:1, reason:'Distance between adjacent calibrated meter ticks.'}];
  assert.deepEqual(verifyReviewed([{...row,line:85}], allow), []);
  assert.match(verifyReviewed([{...row,selector:'.toolbar'}], allow).join('\n'), /Unreviewed pixel/);
  assert.match(verifyReviewed([row,row], allow).join('\n'), /Unreviewed pixel/);
  assert.match(verifyReviewed([], allow).join('\n'), /Stale pixel/);
  assert.match(verifyReviewed([row], [{...allow[0],reason:''}]).join('\n'), /Invalid/);
});
test('plain Operations CSS cannot introduce an ad hoc badge or borrow a media exception', () => {
  const app = 'apps/web/src/styles.css', feature = 'apps/web/features/example/example.css';
  assert.equal(checkOperationsCss(app, '.nav-item{background:#282828}').length, 1);
  assert.equal(checkOperationsCss(app, ':root{--special-ui-pink:#fce}').length, 1);
  assert.equal(checkOperationsCss(feature, '.modal video{background:#000}').length, 1);
  assert.equal(checkOperationsCss(app, '.modal video{background:#000}.nav-item{background:var(--ui-selected)}').length, 0);
});
