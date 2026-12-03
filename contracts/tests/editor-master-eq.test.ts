import { describe, expect, it } from 'vitest';
import { GEQ_BANDS_HZ, GEQ_PRESETS, clampGeq, flatGeq, geqFilters, geqNodes, geqResponseDb, validGeq } from '../editor-master-eq.ts';
import { activeMaster, masterFilters, validMaster } from '../editor-audio.ts';
import { masterChain, loudnessCeilingDb, parseTruePeak } from '../../apps/server/src/editor/render-fx.ts';

describe('32-band master GEQ', () => {
  it('has 32 ascending ISO centres below Nyquist', () => {
    expect(GEQ_BANDS_HZ).toHaveLength(32);
    expect(GEQ_BANDS_HZ.every((f, i) => i === 0 || f > GEQ_BANDS_HZ[i - 1]!)).toBe(true);
    expect(GEQ_BANDS_HZ.at(-1)).toBeLessThan(24000);
  });
  it('validates bounds, length and steps', () => {
    expect(validGeq({ bands: flatGeq() })).toBe(true);
    expect(validGeq({ bands: flatGeq().slice(1) })).toBe(false);
    expect(validGeq({ bands: [13, ...flatGeq().slice(1)] })).toBe(false);
    expect(validGeq({ bands: [0.3, ...flatGeq().slice(1)] })).toBe(false);
    expect(validGeq({ bands: flatGeq(), x: 1 })).toBe(false);
  });
  it('flat or bypassed emits no filter; master omits flat geq', () => {
    expect(geqFilters({ bands: flatGeq() })).toEqual([]);
    const b = [...flatGeq()]; b[18] = 3;
    expect(geqFilters({ bands: b, bypass: true })).toEqual([]);
    expect(geqFilters({ bands: b })).toEqual(['equalizer=f=1000:t=q:w=4.318:g=3']);
    expect(geqNodes({ bands: b })[0]).toMatchObject({ filter: 'peaking', frequency: 1000, gainDb: 3 });
    expect(activeMaster({ master: { geq: { bands: flatGeq() } } })).toBeNull();
    expect(validMaster({ geq: { bands: b } })).toBe(true);
    expect(masterFilters({ master: { widthPct: 120, geq: { bands: b }, limiterDb: -2 } })[1]).toBe('equalizer=f=1000:t=q:w=4.318:g=3');
  });
  it('clamps and snaps; presets are valid', () => {
    expect(clampGeq({ bands: [20, -0.26] })!.bands.slice(0, 2)).toEqual([12, -0.5]);
    expect(clampGeq({ bands: [] })).toBeNull();
    for (const p of GEQ_PRESETS) expect(validGeq({ bands: p.bands })).toBe(true);
  });
  it('response peaks at band gain', () => {
    const b = [...flatGeq()]; b[18] = 6;
    expect(geqResponseDb({ bands: b }, 1000)).toBeCloseTo(6, 1);
    expect(Math.abs(geqResponseDb({ bands: b }, 100))).toBeLessThan(0.2);
  });
  it('runs GEQ in float before loudness and guards AAC headroom', () => {
    const b = [...flatGeq()]; b[0] = -6;
    const m = masterChain({ master: { geq: { bands: b }, limiterDb: -1 } }, 1000);
    expect(m.pre[0]).toMatch(/^aformat=sample_fmts=flt/);
    expect(m.post.find((f) => f.startsWith('alimiter'))).toContain('limit=0.841395');
    expect(loudnessCeilingDb({})).toBe(-1.5);
    expect(parseTruePeak('  True peak:\n    Peak:       -1.4 dBFS')).toBe(-1.4);
  });
});

import { applyCommands as applyGeq } from '../editor-commands.ts';
describe('set_master geq_bands', () => {
  const base = { version: 1 as const, title: 't', aspect: '16:9' as const, muted: false, clips: [{ id: 'c', assetId: 'a', inMs: 0, outMs: 1000 }], captions: [] };
  const ctx = { assets: { a: { durationMs: 1000 } } };
  it('stores 32 bands, keeps them through other master edits, bypasses and clears', () => {
    const bands = Array(32).fill(0); bands[17] = 3; bands[3] = -6;
    const a = applyGeq(base, [{ op: 'set_master', geq_bands: bands }, { op: 'set_master', limiter_db: -1 }], ctx);
    if (!a.ok) throw new Error(a.error.hint);
    expect(a.project.master).toEqual({ geq: { bands }, limiterDb: -1 });
    const b = applyGeq(a.project, [{ op: 'set_master', geq_bypass: true }], ctx);
    if (!b.ok) throw new Error(b.error.hint);
    expect(b.project.master?.geq).toEqual({ bands, bypass: true });
    const c = applyGeq(b.project, [{ op: 'set_master', clear: ['geq'] }], ctx);
    if (!c.ok) throw new Error(c.error.hint);
    expect(c.project.master).toEqual({ limiterDb: -1 });
  });
  it('rejects a wrong length, an out-of-range gain and an off-step gain with the exact path', () => {
    const e = (cmd: object) => { const r = applyGeq(base, [cmd], ctx); return r.ok ? null : [r.error.code, r.error.path]; };
    expect(e({ op: 'set_master', geq_bands: Array(31).fill(0) })).toEqual(['wrong_type', 'geq_bands']);
    const hot = Array(32).fill(0); hot[5] = 13; expect(e({ op: 'set_master', geq_bands: hot })).toEqual(['out_of_range', 'geq_bands[5]']);
    const odd = Array(32).fill(0); odd[9] = 0.3; expect(e({ op: 'set_master', geq_bands: odd })).toEqual(['out_of_range', 'geq_bands[9]']);
  });
});
