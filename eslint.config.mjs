import { plugin as shadcn } from '@shadcn/lint';
import tsParser from '@typescript-eslint/parser';
import { defineConfig } from 'eslint/config';

// Existing viewport math, intrinsic grids and inherited values are component structure, not
// a second spacing/paint palette. Exceptions are exact utilities in one file, never directories.
const structural = {
  'ClipInspector.tsx': ['grid-cols-[1fr_1fr_auto]'],
  'Dialogs.tsx': ['max-h-[50vh]', 'grid-cols-[56px_minmax(0,1fr)_minmax(0,1.4fr)_104px]'],
  'FinishDialog.tsx': ['max-h-[65vh]'],
  'SearchMoments.tsx': ['max-h-[50vh]'],
  'Studio.tsx': ['max-w-[36vw]'],
  'Timeline.tsx': ['max-w-[calc(100vw-16px)]'],
  'ui/Command.tsx': ['top-[18vh]', 'max-h-[60vh]', 'max-w-[calc(100vw-24px)]'],
  'ui/Dialog.tsx': ['max-h-[calc(100dvh-32px)]', 'max-w-[calc(100vw-24px)]'],
  'ui/ScrollArea.tsx': ['rounded-[inherit]'],
  'ui/Toast.tsx': ['max-w-[calc(100vw-24px)]'],
};

// Both the workbench and the owner screens are checked, including TS class helpers.
// Static Tailwind classes and literal SVG paint are this gate's concern, not custom CSS
// selectors or runtime values. Banning inline styles/unknown classes here would also ban
// legitimate playhead coordinates, export colors and ordinary CSS-driven components.
export default defineConfig([
  { ignores: ['**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}', '**/e2e/**', '**/editor-e2e/**', '**/ui/demo/**', '**/dist/**', '**/node_modules/**'] },
  {
    files: ['apps/web/{src,features}/**/*.{ts,tsx}'],
    languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
    plugins: { shadcn },
    settings: {
      shadcn: {
        note: 'Use the semantic tokens in DESIGN.md and apps/web/src/editor/tailwind.css.',
      },
    },
    rules: {
      'shadcn/no-raw-colors': ['error', { allow: [], deny: ['*-white', '*-black'] }],
      'shadcn/no-arbitrary-values': 'error',
    },
  },
  // The primitive kit also exports shared class strings (e.g. cn.ts/iconSlot).
  // cn, clsx, twMerge and cva call sites are recognized by the official plugin elsewhere.
  {
    files: ['apps/web/src/editor/ui/*.{ts,tsx}'],
    rules: {
      'shadcn/no-raw-colors': ['error', { scanAllStrings: true, allow: [], deny: ['*-white', '*-black'] }],
      'shadcn/no-arbitrary-values': ['error', { scanAllStrings: true }],
    },
  },
  ...Object.entries(structural).map(([file, allow]) => ({
    files: [`apps/web/src/editor/${file}`],
    rules: { 'shadcn/no-arbitrary-values': ['error', { allow, scanAllStrings: file.startsWith('ui/') }] },
  })),
]);
