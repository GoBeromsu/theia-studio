// Exercise the actual flat config and installed plugin. No fixture is written into
// the app or scanned by Tailwind. A missing theme must not silently weaken this gate.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const lint = new ESLint({ cwd, allowInlineConfig: false });
const cases = [
  ['declared semantic colors and the spacing scale', '<button className="bg-primary text-primary-foreground focus-visible:outline-ring px-2" />', []],
  ['editor CSS variable size and legacy selector', '<div className="ed-app h-(--h-ctl) bg-panel text-fg-2" />', []],
  ['palette color in cn()', 'const classes = cn("px-2", "hover:bg-pink-500");', ['shadcn/no-raw-colors']],
  ['undeclared theme color', '<div className="bg-misspelled-surface" />', ['shadcn/no-raw-colors']],
  ['white is not a substitute for a semantic foreground', '<span className="text-white" />', ['shadcn/no-raw-colors']],
  ['literal color', '<div className="bg-[#123456]" />', ['shadcn/no-arbitrary-values']],
  ['off-scale spacing in a CVA variant', 'const button = cva("inline-flex", { variants: { density: { compact: "p-[13px]" } } });', ['shadcn/no-arbitrary-values']],
  ['intrinsic SVG paint', '<svg><path stroke="#aabbcc" /></svg>', ['shadcn/no-raw-colors']],
];

async function verify(filePath, name, code, expected) {
  const [result] = await lint.lintText(code, { filePath });
  assert.ok(result, `ESLint skipped ${filePath}`);
  assert.deepEqual(result.messages.map(m => m.ruleId), expected, `${filePath}: ${name}\n${result.messages.map(m => m.message).join('\n')}`);
}
for (const filePath of ['apps/web/src/editor/DesignLintProbe.tsx', 'apps/web/features/board/DesignLintProbe.tsx']) {
  for (const [name, code, expected] of cases) await verify(filePath, name, code, expected);
}
// A hard-coded palette position allowed in the command dialog must not become a global exception.
const layer = '<div className="top-[18vh]" />';
await verify('apps/web/src/editor/ui/Command.tsx', 'command placement', layer, []);
await verify('apps/web/src/editor/ui/Other.tsx', 'same placement elsewhere', layer, ['shadcn/no-arbitrary-values']);
console.log(`shadcn: ${cases.length * 2 + 2} positive/negative probes passed (editor + owner studio)`);
