#!/usr/bin/env node
// Project the official Google DESIGN.md model onto the two independently themed UI roots.
// No browser/runtime dependencies. --check is read-only; --write replaces only the generated file.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lint, contrastRatio } from '@google/design.md/linter';
import { checkOperationsCss } from './check-operations-css.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'apps/web/src/design-system.css');
const modes = ['dark', 'grey', 'light'];
const scale = { half: 'space-half', one: 'space-1', 'one-half': 'space-1-5', two: 'space-2', 'two-half': 'space-2-5', three: 'space-3', 'three-half': 'space-3-5', four: 'space-4', five: 'space-5', six: 'space-6', eight: 'space-8', control: 'control', head: 'head', row: 'row' };
const invariant = (condition, message) => { if (!condition) throw new Error(message); };
const dimension = (d) => `${d.value}${d.unit}`;
const block = (selector, entries) => `${selector} {\n${entries.map(([name, value]) => `  --ui-${name}: ${value};`).join('\n')}\n}`;

export function compile(md) {
  const { designSystem: model, findings } = lint(md);
  // Google only sees references in DESIGN.md's example components. Runtime consumers are checked separately below.
  const unusedInExamples = findings.filter(f => f.rule === 'orphaned-tokens');
  const invalid = findings.filter(f => f.severity !== 'info' && f.rule !== 'orphaned-tokens');
  invariant(!invalid.length, invalid.map(f => `${f.path || 'DESIGN.md'} [${f.rule || f.severity}] ${f.message}`).join('\n'));
  const roles = [...model.colors.keys()].filter(k => k.startsWith('dark.')).map(k => k.slice(5));
  invariant(roles.length > 0, 'DESIGN.md: no colors.dark roles');
  for (const k of model.colors.keys()) invariant(k === 'primary' || modes.some(m => k.startsWith(`${m}.`) && roles.includes(k.slice(m.length + 1))), `unmapped colour: ${k}`);
  for (const f of unusedInExamples) invariant(modes.some(m => f.path?.startsWith(`colors.${m}.`)), `Unused token outside the themed palette: ${f.path}`);
  const palette = (mode) => roles.map(role => {
    const v = model.colors.get(`${mode}.${role}`);
    invariant(v?.type === 'color' && (v.a ?? 1) === 1, `colors.${mode}.${role}: expected an opaque colour in every mode`);
    return [role, v.hex];
  });
  const pairs = [];
  function pair(mode, fg, bg, floor) {
    const a = model.colors.get(`${mode}.${fg}`), b = model.colors.get(`${mode}.${bg}`);
    invariant(a && b, `Missing contrast role: ${mode}.${fg} / ${bg}`);
    const ratio = contrastRatio(a, b);
    invariant(ratio >= floor, `${mode}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1 (minimum ${floor}:1)`);
    pairs.push({mode, fg, bg, ratio});
  }
  for (const mode of modes) {
    palette(mode);
    for (const fg of ['fg', 'muted', 'subtle']) for (const bg of ['canvas', 'sidebar', 'panel', 'field', 'hover', 'raised', 'selected']) pair(mode, fg, bg, 4.5);
    for (const fg of ['success', 'warning', 'danger', 'link', 'time']) pair(mode, fg, 'panel', 4.5);
    for (const bg of ['canvas', 'panel', 'hover', 'selected']) pair(mode, 'focus', bg, 3);
    pair(mode, 'canvas', 'fg', 7); pair(mode, 'canvas', 'primary-hover', 4.5);
  }
  invariant(model.colors.get('primary')?.hex === model.colors.get('dark.fg')?.hex, 'colors.primary must resolve to the default action ink (dark.fg)');
  const sizes = [...model.spacing].map(([k, d]) => { invariant(Object.hasOwn(scale, k), `Unmapped spacing.${k}`); return [scale[k], dimension(d)]; });
  for (const k of Object.keys(scale)) invariant(model.spacing.has(k), `Missing spacing.${k}`);
  const typography = [...model.typography].map(([name, t]) => { invariant(t.fontSize, `Missing typography.${name}.fontSize`); return [`text-${name}`, dimension(t.fontSize)]; });
  const family = model.typography.get('body')?.fontFamily;
  invariant(family, 'Missing typography.body.fontFamily');
  const geometry = [...sizes, ...[...model.rounded].map(([k, d]) => [`radius-${k}`, dimension(d)]), ...typography, ['font', family]];
  const aliases = [['primary', 'var(--ui-fg)'], ['primary-fg', 'var(--ui-canvas)'], ['selected-fg', 'var(--ui-fg)']];
  const css = [
    '/* Generated from /DESIGN.md by pnpm design:sync. Do not edit. */',
    block(':root', geometry),
    // Explicit editor roots must ignore the OS scheme, even under a light :root.
    block(':root, .ed-app, .studio-editor-loading', [...palette('dark'), ...aliases]),
    '@media (prefers-color-scheme: light) {\n' + block(':root', palette('light')).replace(/^/gm, '  ') + '\n}',
    block(".ed-app[data-theme='grey'],\n:root[data-ed-theme='grey'] .ed-app:not([data-theme='dark']),\n:root[data-ed-theme='grey'] .studio-editor-loading", palette('grey')),
    '',
  ].join('\n\n').trimEnd() + '\n';
  return { css, roles, pairs, unusedInExamples: unusedInExamples.length, names: new Set([...roles, ...aliases.map(([k]) => k), ...geometry.map(([k]) => k)].map(k => `--ui-${k}`)) };
}

function sources(dir) {
  return readdirSync(dir, {withFileTypes: true}).flatMap(x => {
    const p = join(dir, x.name);
    return x.isDirectory() ? (/^(?:e2e|__tests__)$/.test(x.name) ? [] : sources(p)) : /\.(?:css|tsx?)$/.test(p) && !/\.(?:test|spec)\.tsx?$/.test(p) && p !== output ? [p] : [];
  });
}
function checkConsumers(contract) {
  const hits = new Set();
  for (const file of ['apps/web/src','apps/web/features'].flatMap(p => sources(join(root, p)))) {
    const source = readFileSync(file, 'utf8');
    const rel = relative(root, file).replaceAll('\\', '/');
    if (rel.endsWith('.css') && !rel.startsWith('apps/web/src/editor/')) {
      const errors = checkOperationsCss(rel, source);
      invariant(!errors.length, errors.map(e => `${rel}:${e.line} ${e.message}. Use a semantic token from DESIGN.md.`).join('\n'));
    }
    const text = source.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of text.matchAll(/(--ui-[\w-]+)\s*(:|\b)/g)) {
      invariant(contract.names.has(m[1]), `${relative(root,file)}: undeclared token ${m[1]}. Add it to DESIGN.md or use an existing role.`);
      invariant(!(file.endsWith('.css') && m[2] === ':'), `${relative(root,file)}: ${m[1]} is read-only. Change DESIGN.md instead.`);
      hits.add(m[1]);
    }
  }
  for (const role of contract.roles) invariant(hits.has(`--ui-${role}`) || ['fg','canvas'].includes(role), `Unused runtime colour: ${role}. Remove it or wire it to a real control.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2] ?? '--check';
    invariant(['--check', '--write'].includes(mode), 'Usage: node scripts/design-contract.mjs --check | --write');
    const c = compile(readFileSync(join(root, 'DESIGN.md'), 'utf8'));
    if (mode === '--write') writeFileSync(output, c.css);
    else {
      invariant(readFileSync(output, 'utf8') === c.css, 'Generated design-system.css is stale. Run pnpm design:sync and review the diff.');
      checkConsumers(c);
    }
    console.log(`design: ${mode === '--write' ? 'generated' : 'verified'} ${relative(root,output)}; ${modes.length} modes, ${c.roles.length} colour roles, ${c.pairs.length} contrast pairs. Google: ${c.unusedInExamples} colour references outside its example components (checked against UI source by --check).`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
