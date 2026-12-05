#!/usr/bin/env node
// Cutroom editor CSS lint. Keeps every editor stylesheet on tokens.css.
// Idea from shadcn-ui/lint (no-raw-colors): each error says how to fix it, so a person or a coding agent can act on it.
// Usage: node scripts/check-editor-css.mjs [dir-or-file ...]   (default: apps/web/src/editor)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIALOG_SHADOW = '0 20px 60px #000a';

/**
 * The whole allow-list. An entry exempts ONE rule for ONE selector in ONE file (selector '*' = the whole file).
 * Add an entry only for pixels that must match the FFmpeg export or the picture itself, and say why.
 */
export const EXCEPTIONS = [
  { file: 'tokens.css', selector: '*', rule: 'raw-color', why: 'the token definitions: the one place colours are written' },
  { file: 'motion.css', selector: '.ed-motion-text', rule: 'font-family', why: 'burned-in graphics use the export font stack so preview matches FFmpeg' },
  { file: 'monitor.css', selector: '.ed-mon-output', rule: 'raw-color', why: 'picture black: the frame is black in every theme' },
  { file: 'monitor.css', selector: '.ed-mon .ed-mon-video', rule: 'raw-color', why: 'picture black behind letterboxed video' },
  { file: 'monitor.css', selector: '.ed-mon-captions', rule: 'raw-color', why: 'burned-in caption white, identical to the export' },
  { file: 'monitor.css', selector: '.ed-mon-captions', rule: 'font-family', why: 'burned-in caption font stack, identical to the export' },
  { file: 'monitor.css', selector: '.ed-mon-captions span', rule: 'raw-color', why: 'burned-in caption box, identical to the export' },
];

const COLOR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/i;
const NAMED = /(?:^|[\s,(])(white|black|red|green|blue|yellow|orange|purple|pink|gr[ae]y|silver|navy|teal|gold)(?=$|[\s,;)!])/i;
const COLOR_PROPS = /^(?:color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|fill|stroke|caret-color|accent-color|text-decoration(?:-color)?|column-rule(?:-color)?|box-shadow|text-shadow|filter|scrollbar-color|--[\w-]+)$/i;

const FIX = {
  'focus-is-not-time': 'Use var(--ui-focus) for keyboard focus, not the timeline or playhead ink.',
  'raw-color': 'Use a shared role from DESIGN.md (or its editor alias, var(--c-…)). For a tint, use color-mix on the role. Only media and instrument colours belong in editor/tokens.css.',
  'font-family': 'Use var(--f-ui) (or inherit). No monospace: numbers get font-variant-numeric: tabular-nums, which .ed-app already sets.',
  uppercase: 'Remove it. Cutroom has no uppercase kickers; write the label in sentence case in the markup.',
  'box-shadow': 'Remove it (or box-shadow: none). Separate surfaces with a 1px var(--c-line) border; mark a state with background or outline. Only a dialog may use box-shadow: var(--shadow-dialog).',
};

/** Blanks comments and string contents but keeps every newline, so offsets map to the original lines. */
function mask(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      out += c + text.slice(i + 1, j).replace(/[^\n]/g, '_') + (text[j] === c ? c : '');
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Yields every declaration with its innermost selector and 1-based line. */
export function declarations(text) {
  const src = mask(text);
  const out = [];
  const stack = [];
  let buf = '';
  let start = 0;
  let line = 1;
  let bufLine = 1;
  let depth = 0; // parentheses, so a ';' or ':' inside url()/:is() is not a boundary
  const flush = () => {
    const raw = buf;
    buf = '';
    const m = /^\s*([\w-]+)\s*:([\s\S]*)$/.exec(raw);
    if (!m || !stack.length) return;
    const lead = raw.length - raw.trimStart().length;
    const lineOf = bufLine + (raw.slice(0, lead).match(/\n/g)?.length ?? 0);
    out.push({ selector: stack[stack.length - 1], prop: m[1].toLowerCase(), value: m[2].replace(/\s+/g, ' ').trim(), line: lineOf, original: text.slice(start + lead, start + raw.length).replace(/\s+/g, ' ').trim() });
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (!buf.length) {
      bufLine = line;
      start = i;
    }
    if (c === '\n') line++;
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && c === '{') {
      // Parse with masked text but report the real selector, including quoted data/ARIA state.
      stack.push(text.slice(start, i).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim());
      buf = '';
    } else if (depth === 0 && c === '}') {
      flush();
      stack.pop();
    } else if (depth === 0 && c === ';') {
      flush();
    } else {
      buf += c;
    }
  }
  return out;
}

function violationsOf(d) {
  const found = [];
  const { prop, value } = d;
  const v = value.replace(/\s*!important$/i, '');
  if (COLOR_PROPS.test(prop) || prop === 'font') {
    // The dialog shadow literal is the one sanctioned value; var() and color-mix() carry tokens, not colours.
    const rest = prop === 'box-shadow' && v === DIALOG_SHADOW ? '' : v.replace(/var\(\s*--[\w-]+\s*\)/g, 'var').replace(/color-mix\(/gi, 'mix(');
    const raw = HEX.exec(rest)?.[0] ?? COLOR_FN.exec(rest)?.[0] ?? (prop === 'font' ? null : NAMED.exec(rest)?.[1]) ?? null;
    if (raw) found.push({ rule: 'raw-color', what: `raw colour "${raw.replace(/\($/, '(…)')}"` });
  }
  if (prop === 'font-family' && !/^(?:var\(--f-ui\)|inherit)$/.test(v)) found.push({ rule: 'font-family', what: `font-family "${v}"` });
  if (prop === 'font' && !/^(?:inherit|initial|unset)$/.test(v) && !/var\(--f-ui\)\s*$/.test(v)) found.push({ rule: 'font-family', what: `font shorthand with its own family "${v}"` });
  if (/:focus(?:-visible|-within)?\b/.test(d.selector) && /var\(\s*--(?:c-accent|ui-time)(?:-(?:hi|wash))?\s*\)/.test(v)) found.push({ rule: 'focus-is-not-time', what: 'focus is coupled to playhead colour' });
  if (prop === 'text-transform' && /\buppercase\b/i.test(v)) found.push({ rule: 'uppercase', what: 'text-transform: uppercase' });
  if (prop === 'box-shadow' && !/^(?:none|var\(--shadow-dialog\))$/.test(v) && v !== DIALOG_SHADOW) found.push({ rule: 'box-shadow', what: `box-shadow "${v}"` });
  return found;
}

/** Lints one stylesheet. `file` is only used for the allow-list and the messages. */
export function checkCss(file, text, exceptions = EXCEPTIONS) {
  const name = basename(file);
  const errors = [];
  for (const d of declarations(text)) {
    for (const f of violationsOf(d)) {
      const allowed = exceptions.some((e) => e.file === name && e.rule === f.rule && (e.selector === '*' || e.selector === d.selector));
      if (!allowed) errors.push({ file, line: d.line, selector: d.selector, prop: d.prop, value: d.value, rule: f.rule, message: `${f.what} in \`${d.selector} { ${d.original} }\``, fix: FIX[f.rule] });
    }
  }
  return errors;
}

/** Allow-list entries that no longer match anything, so the list cannot rot. */
export function staleExceptions(files, exceptions = EXCEPTIONS) {
  return exceptions.filter((e) => {
    const hit = files.find((f) => basename(f.file) === e.file);
    if (!hit) return true;
    return checkCss(hit.file, hit.text, []).every((v) => v.rule !== e.rule || (e.selector !== '*' && e.selector !== v.selector));
  });
}

function cssFiles(target) {
  if (statSync(target).isFile()) return target.endsWith('.css') ? [target] : [];
  return readdirSync(target, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? cssFiles(join(target, e.name)) : e.name.endsWith('.css') ? [join(target, e.name)] : []))
    .sort();
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const targets = argv.length ? argv.map((a) => resolve(a)) : [join(root, 'apps/web/src/editor')];
  const files = targets.flatMap(cssFiles).map((file) => ({ file: relative(root, file), text: readFileSync(file, 'utf8') }));
  const errors = files.flatMap((f) => checkCss(f.file, f.text));
  const stale = argv.length ? [] : staleExceptions(files);
  for (const e of errors) console.error(`${e.file}:${e.line}  [${e.rule}] ${e.message}\n    fix: ${e.fix}`);
  for (const s of stale) console.error(`scripts/check-editor-css.mjs  [stale-exception] ${s.file} "${s.selector}" (${s.rule}) no longer matches anything.\n    fix: delete this entry from EXCEPTIONS.`);
  if (errors.length || stale.length) {
    console.error(`\ncutroom css: ${errors.length} violation(s), ${stale.length} stale exception(s) in ${files.length} file(s). Rules: docs/cutroom-design-system.md`);
    return 1;
  }
  console.log(`cutroom css: ${files.length} file(s) clean (${EXCEPTIONS.length} documented exception(s))`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
