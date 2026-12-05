import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

type Violation = { file: string; line: number; selector: string; rule: string; message: string; fix: string };
type Exception = { file: string; selector: string; rule: string; why: string };
type Lint = {
  checkCss: (file: string, text: string, exceptions?: Exception[]) => Violation[];
  staleExceptions: (files: { file: string; text: string }[], exceptions?: Exception[]) => Exception[];
  EXCEPTIONS: Exception[];
};
const script = new URL('../../../../scripts/check-editor-css.mjs', import.meta.url).href;
const lint = (await import(/* @vite-ignore */ script)) as Lint;
const rules = (css: string, file = 'x.css'): string[] => lint.checkCss(file, css).map((v) => v.rule);

describe('check-editor-css', () => {
  it('flags raw colours in any notation and says how to fix them', () => {
    expect(rules('.a{color:#fff}')).toEqual(['raw-color']);
    expect(rules('.a{background:rgb(0 0 0 / 50%)}')).toEqual(['raw-color']);
    expect(rules('.a{border:1px solid hsl(0 0% 50%)}')).toEqual(['raw-color']);
    expect(rules('.a{color:white}')).toEqual(['raw-color']);
    expect(rules('.a{--mine:#123456}')).toEqual(['raw-color']);
    const [v] = lint.checkCss('x.css', '\n\n.a{\n  color: #abc;\n}');
    expect(v).toMatchObject({ line: 4, selector: '.a', rule: 'raw-color' });
    expect(v!.fix).toContain('var(--c-');
  });
  it('accepts tokens, color-mix on tokens, and non-colour values', () => {
    expect(rules('.a{color:var(--c-text);background:color-mix(in srgb,var(--c-gap) 70%,transparent);white-space:nowrap;border:1px solid transparent;fill:currentColor}')).toEqual([]);
    expect(rules('/* #fff rgb(0,0,0) */ .a{content:"#fff";color:var(--c-text)}')).toEqual([]);
    expect(rules('@media (max-width:830px){.a{color:var(--c-text)}.b{color:#fff}}')).toEqual(['raw-color']);
  });
  it('does not let keyboard focus reuse time or playhead colours', () => {
    expect(rules('.tab:focus-visible{outline:2px solid var(--c-accent)}')).toEqual(['focus-is-not-time']);
    expect(rules('.bank:focus-within{border-color:var(--ui-time-hi)}')).toEqual(['focus-is-not-time']);
    expect(rules('.tab:focus-visible{outline:2px solid var(--ui-focus)}.head{background:var(--ui-time)}')).toEqual([]);
  });
  it('allows only the UI font', () => {
    expect(rules('.a{font-family:ui-monospace,monospace}')).toEqual(['font-family']);
    expect(rules('.a{font:500 12px/1 Menlo}')).toEqual(['font-family']);
    expect(rules('.a{font-family:var(--f-ui)}.b{font-family:inherit}.c{font:inherit}.d{font:600 var(--fs-1)/1.3 var(--f-ui)}')).toEqual([]);
  });
  it('refuses uppercase and every shadow but the dialog one', () => {
    expect(rules('.a{text-transform:uppercase}')).toEqual(['uppercase']);
    expect(rules('.a{box-shadow:0 1px 2px var(--c-gap)}')).toEqual(['box-shadow']);
    expect(rules('.a{box-shadow:inset 2px 0 0 var(--c-accent)}')).toEqual(['box-shadow']);
    expect(rules('.a{box-shadow:none}.b{box-shadow:var(--shadow-dialog)}.c{box-shadow:0 20px 60px #000a}')).toEqual([]);
  });
  it('exceptions are per file, selector and rule', () => {
    expect(rules('.ed-mon-output{background:#000}', 'monitor.css')).toEqual([]);
    expect(rules('.ed-mon-output{background:#000}', 'studio.css')).toEqual(['raw-color']);
    expect(rules('.ed-mon-bar{background:#000}', 'monitor.css')).toEqual(['raw-color']);
    expect(lint.EXCEPTIONS.every((e) => e.why.length > 10)).toBe(true);
    expect(lint.EXCEPTIONS.length).toBeLessThanOrEqual(8);
  });
  it('reports allow-list entries that match nothing', () => {
    const ex = [{ file: 'a.css', selector: '.a', rule: 'raw-color', why: 'test entry only' }];
    expect(lint.staleExceptions([{ file: 'a.css', text: '.a{color:#fff}' }], ex)).toEqual([]);
    expect(lint.staleExceptions([{ file: 'a.css', text: '.a{color:var(--c-text)}' }], ex)).toEqual(ex);
  });
  it('the stylesheets this owner maintains are clean', () => {
    const dir = fileURLToPath(new URL('.', import.meta.url));
    const mine = ['tokens.css', 'export-dialog.css'].filter((f) => readdirSync(dir).includes(f));
    expect(mine).toHaveLength(2);
    for (const f of mine) expect(lint.checkCss(f, readFileSync(dir + f, 'utf8')), f).toEqual([]);
  });
});
