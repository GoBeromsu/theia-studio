import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { legacyGoldens } from './editor-motion-golden-fixture.ts';

describe('legacy graphic layouts (no place, no project motion)', () => {
  it('render exactly as they did at b7a68db for every kind x style x aspect, including per-frame motion', () => {
    const want = JSON.parse(readFileSync(new URL('./editor-motion-golden.snapshot.json', import.meta.url), 'utf8'));
    expect(JSON.parse(JSON.stringify(legacyGoldens()))).toEqual(want);
  });
});
