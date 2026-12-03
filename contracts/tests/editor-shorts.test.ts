import { describe, expect, it } from 'vitest';
import { durationOf, sequenceCaptions, sequenceMarkers, sequenceMusic, validateEditorProjectShape, type EditorCaption, type EditorProject } from '../editor.ts';
import { sequenceGraphics } from '../editor-motion.ts';
import {
  SHORT_DEFAULTS, SHORT_SCORE_MAX, SHORT_WEIGHTS, makeShort, shortCandidates, shortScore, shortSentences,
  type ShortCandidate, type ShortEvidence, type ShortOptions,
} from '../editor-shorts.ts';

const freeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
/** One clip per length (source starts at 1000 so source time != sequence time); captions given in SEQUENCE ms. */
function film(lengths: number[], caps: [startMs: number, endMs: number, text: string][] = []): EditorProject {
  let at = 0;
  const spans = lengths.map((length, i) => {
    const span = { id: `c${i}`, at, length };
    at += length;
    return span;
  });
  const captions: EditorCaption[] = caps.map(([a, b, text], i) => {
    const s = spans.find((x) => a >= x.at && b <= x.at + x.length)!;
    return { id: `cap${i}`, clipId: s.id, startMs: 1000 + a - s.at, endMs: 1000 + b - s.at, text };
  });
  return { version: 1, title: '원본', aspect: '16:9', muted: false, clips: spans.map((s) => ({ id: s.id, assetId: 'v', inMs: 1000, outMs: 1000 + s.length })), captions };
}
/** 24 captions of 2 s every 2.5 s, four words each, every one a full sentence; `first` replaces caption 0. */
const steady = (lengths: number[], first = '하나 둘 셋 넷.') =>
  film(lengths, Array.from({ length: 24 }, (_, i) => [i * 2500, i * 2500 + 2000, i === 0 ? first : '하나 둘 셋 넷.']));
const spans = (list: ShortCandidate[]) => list.map((c) => [c.startMs, c.endMs]);

describe('sentences', () => {
  it('end at terminal punctuation or a gap of 600 ms', () => {
    const p = film([20_000], [
      [0, 1000, '안녕하세요'], [1100, 2500, '오늘은 컷 편집입니다.'], [2600, 3000, '다음'], [3600, 4000, '끝났나?"'], [4100, 5000, 'still going'], [5599, 6000, 'same'], [6600, 7000, '마지막'],
    ]);
    expect(shortSentences(p)).toEqual([
      { startMs: 0, endMs: 2500, text: '안녕하세요 오늘은 컷 편집입니다.', terminal: true },
      { startMs: 2600, endMs: 3000, text: '다음', terminal: false },
      { startMs: 3600, endMs: 4000, text: '끝났나?"', terminal: true },
      { startMs: 4100, endMs: 6000, text: 'still going same', terminal: false },
      { startMs: 6600, endMs: 7000, text: '마지막', terminal: false },
    ]);
    expect(shortSentences(film([1000]))).toEqual([]);
  });
});

describe('scoring weights (exact values)', () => {
  it('documents the weights', () => {
    expect(SHORT_WEIGHTS).toEqual({
      hookWindowMs: 8000, hookSignal: 5, energyMax: 15, energySpanLu: 3, paceMax: 10, paceFullWps: 2, pauseFree: 0.2, pauseZero: 0.5,
      payoffTerminal: 5, payoffQuiet: 5, quietMs: 300, quietWindowMs: 600, cutPoint: 1, cutMax: 5, greetingPenalty: 20, openerPenalty: 15,
      minSilenceMs: 350, overlapShare: 1 / 3,
    });
    expect(SHORT_DEFAULTS).toEqual({ count: 3, minMs: 15_000, maxMs: 60_000, targetMs: 35_000 });
    expect(SHORT_SCORE_MAX).toBe(60);
  });
  const R = { startMs: 0, endMs: 37_000 };
  const at = (p: EditorProject, e?: ShortEvidence, range = R) => shortScore(freeze(p), range, e && freeze(e))!;
  it('baseline: pace 60 words / 37 s / 2 x 10 = 8.108, payoff 5 + 5', () => {
    expect(at(steady([60_000]))).toEqual({ startMs: 0, endMs: 37_000, score: 18.1, reasons: ['말이 촘촘함', '문장으로 맺음', '끝에 쉼'] });
    expect(shortCandidates(steady([60_000]), {}, { count: 20 }).find((c) => c.startMs === 0)).toEqual(at(steady([60_000])));
  });
  it('hook: 5 per signal in the first 8 s', () => {
    expect(at(steady([60_000], '왜 3번 자꾸 틀릴까요?'))).toMatchObject({ score: 28.1, reasons: ['질문으로 시작', '숫자 등장', '말이 촘촘함', '문장으로 맺음', '끝에 쉼'] });
    expect(at(steady([60_000], '오늘은 정말 쉽게 될까요'))).toMatchObject({ score: 23.1, reasons: ['질문으로 시작', '말이 촘촘함', '문장으로 맺음', '끝에 쉼'] }); // a question ending without the mark
    expect(at(steady([60_000], '여러분 사실은 3번 틀릴까요?')).score).toBe(38.1);
    expect(at(steady([60_000], 'You never get 3 right?')).score).toBe(38.2); // 61 words: 8.243 + 10 + 20
    expect(at(steady([60_000], 'Your mistake, actually.')).score).toBe(28); // 59 words: 7.973 + 10 + 10
    // a signal after the first 8 s does not count
    const late = steady([60_000]);
    late.captions[4] = { ...late.captions[4]!, text: '여러분 3번 자꾸 틀릴까요?' };
    expect(at(late).score).toBe(18.1);
    expect(at(late, undefined, { startMs: 10_000, endMs: 47_000 }).score).toBe(33.1); // question, number, viewer
  });
  it('penalties: greeting -20, conjunction opener -15, never below 0', () => {
    // 18.108 + contrast 5 - opener 15
    expect(at(steady([60_000], '하지만 정말 그럴 겁니다.'))).toEqual({ startMs: 0, endMs: 37_000, score: 8.1, reasons: ['대비 표현', '말이 촘촘함', '문장으로 맺음', '끝에 쉼', '접속사로 시작'] });
    expect(at(steady([60_000], 'And then it broke again.')).score).toBe(3.2); // 61 words: 18.243 - 15
    expect(at(steady([60_000], '이게 바로 그 방법 입니다.')).score).toBe(3.2);
    expect(at(steady([60_000], '이제 바로 시작 합니다.')).score).toBe(18.1); // 이제 is not a pronoun
    expect(at(steady([60_000], '안녕하세요 반갑습니다 시작 합니다.'))).toMatchObject({ score: 0, reasons: ['말이 촘촘함', '문장으로 맺음', '끝에 쉼', '인사·광고로 시작'] });
    expect(at(steady([60_000], '안녕하세요 여러분 3번 할까요?')).score).toBe(13.1); // 18.108 + 15 - 20
    expect(at(steady([60_000], 'This video is sponsored by.')).score).toBe(0); // greeting and opener
    // the candidate list prefers the window that starts after the greeting
    expect(shortCandidates(steady([60_000], '안녕하세요 구독 좋아요 부탁.'), {}, { count: 1, minMs: 37_000, maxMs: 37_000 })[0]!.startMs).toBe(2500);
  });
  it('energy: overlap-weighted LUFS against the median, +-3 LU mapped to 0..15; cuts: 1 per edit point', () => {
    const p = steady([30_000, 30_000]);
    expect(at(p).score).toBe(19.1); // + 1 cut
    // L = (30000 x -14 + 7000 x -20) / 37000 = -15.135; M = -17; (1.865 + 3) / 6 x 15 = 12.162
    expect(at(p, { loudness: [{ clipId: 'c0', integratedLufs: -14 }, { clipId: 'c1', integratedLufs: -20 }] })).toEqual({ startMs: 0, endMs: 37_000, score: 31.3, reasons: ['소리가 큼', '말이 촘촘함', '문장으로 맺음', '끝에 쉼'] });
    expect(at(p, { loudness: [{ clipId: 'c0', integratedLufs: -30 }, { clipId: 'c1', integratedLufs: -20 }] }).score).toBe(19.1); // L - M = -3.1: clamped to 0
    expect(at(p, { loudness: [{ clipId: 'c0', integratedLufs: -17 }, { clipId: 'c1', integratedLufs: null }] }).score).toBe(26.6); // at the median: 7.5
    expect(at(p, { loudness: [{ clipId: 'c0', integratedLufs: -10 }, { clipId: 'c1', integratedLufs: -40 }] }, { startMs: 0, endMs: 29_500 }).score).toBe(33.1); // 48 words / 29.5 s: 8.136 + 10 + 15, no cut inside
    const many = steady([5000, 5000, 5000, 5000, 5000, 5000, 5000, 25_000]);
    expect(at(many)).toMatchObject({ score: 23.1, reasons: ['말이 촘촘함', '문장으로 맺음', '끝에 쉼', '컷이 많음'] }); // 7 cuts capped at 5
  });
  it('pace: pause share above 20 % scales the pace down to 0 at 50 %', () => {
    const p = steady([60_000]);
    const quiet = (ms: number): ShortEvidence => ({ silence: [{ clipId: 'c0', ranges: [{ startMs: 5000, endMs: 5000 + ms }] }] });
    expect(at(p, quiet(7400)).score).toBe(18.1); // 20 %: factor 1
    expect(at(p, quiet(12_950))).toEqual({ startMs: 0, endMs: 37_000, score: 14.1, reasons: ['문장으로 맺음', '끝에 쉼'] }); // 35 %: factor 0.5 => 4.054
    expect(at(p, quiet(18_500)).score).toBe(10); // 50 %
    expect(at(p, quiet(30_000)).score).toBe(10);
    // without silence evidence the time without captions is the pause time: 1 s captions every 2.5 s = 58 % pause
    const sparse = film([60_000], Array.from({ length: 24 }, (_, i) => [i * 2500, i * 2500 + 1000, '하나 둘 셋 넷.']));
    expect(at(sparse, undefined, { startMs: 0, endMs: 36_000 }).score).toBe(10);
    // no captions at all: the word part counts as 1
    expect(at(film([60_000]))).toEqual({ startMs: 0, endMs: 37_000, score: 10, reasons: [] });
    expect(at(film([60_000]), quiet(12_950)).score).toBe(5);
  });
  it('payoff: terminal punctuation 5, quiet after the end 5', () => {
    const noGap = film([60_000], Array.from({ length: 30 }, (_, i) => [i * 2000, i * 2000 + 1950, '하나 둘 셋 넷.']));
    const range = { startMs: 0, endMs: 35_950 };
    // 18 sentences, 72 words: pace 10 (capped) + terminal 5; the next caption follows after 50 ms, so no quiet
    expect(at(noGap, undefined, range)).toEqual({ startMs: 0, endMs: 35_950, score: 15, reasons: ['말이 촘촘함', '문장으로 맺음'] });
    expect(at(noGap, { silence: [{ clipId: 'c0', ranges: [{ startMs: 36_200, endMs: 36_500 }] }] }, range).score).toBe(20);
    expect(at(noGap, { silence: [{ clipId: 'c0', ranges: [{ startMs: 36_200, endMs: 36_499 }] }] }, range).score).toBe(15);
    expect(at(noGap, undefined, { startMs: 0, endMs: 60_000 }).score).toBe(20); // the end of the sequence is quiet
    expect(at(noGap, undefined, { startMs: 0, endMs: 35_000 })).toMatchObject({ score: 14.7, reasons: ['말이 촘촘함', '문장으로 맺음'] }); // cut mid-caption: 68 whole-caption words / 35 s = 9.714, no quiet
    const open = film([60_000], Array.from({ length: 30 }, (_, i) => [i * 2000, i * 2000 + 1950, '하나 둘 셋 넷']));
    expect(at(open, undefined, range)).toEqual({ startMs: 0, endMs: 35_950, score: 10, reasons: ['말이 촘촘함'] });
  });
  it('shortScore rejects bad input', () => {
    const p = steady([60_000]);
    for (const r of [{ startMs: 5, endMs: 5 }, { startMs: -1, endMs: 9 }, { startMs: 0, endMs: 60_001 }, { startMs: 0.5, endMs: 9 }, null as never]) expect(shortScore(p, r)).toBeNull();
    expect(shortScore({ ...p, title: '' }, R)).toBeNull();
  });
});

describe('candidates', () => {
  it('grow to the target on sentence edges, rank by score then start, drop overlaps above 1/3', () => {
    // every window from start 0..22500 lasts 37 s and scores 18.1; later ones are shorter and denser
    const all = shortCandidates(steady([60_000]), {}, { count: 20 });
    expect(all).toEqual([
      { startMs: 35_000, endMs: 59_500, score: 18.2, reasons: ['말이 촘촘함', '문장으로 맺음', '끝에 쉼'] },
      { startMs: 0, endMs: 37_000, score: 18.1, reasons: ['말이 촘촘함', '문장으로 맺음', '끝에 쉼'] },
    ]);
    expect(shortCandidates(steady([60_000]))).toEqual(all);
    expect(spans(shortCandidates(steady([60_000]), {}, { count: 1 }))).toEqual([[35_000, 59_500]]);
    // equal scores: the earlier start wins, and each next one may share at most 1/3
    const even = film([200_000], Array.from({ length: 80 }, (_, i) => [i * 2500, i * 2500 + 2000, '하나 둘 셋 넷.']));
    expect(shortCandidates(even, {}, { count: 4, targetMs: 17_000, maxMs: 17_000, minMs: 17_000 })).toEqual(
      [0, 12_500, 25_000, 37_500].map((startMs) => ({ startMs, endMs: startMs + 17_000, score: 18.2, reasons: ['말이 촘촘함', '문장으로 맺음', '끝에 쉼'] })),
    );
    // a better window outranks an earlier one
    const hooked = film([200_000], Array.from({ length: 80 }, (_, i) => [i * 2500, i * 2500 + 2000, i === 30 ? '여러분 3번 자꾸 틀릴까요?' : '하나 둘 셋 넷.']));
    expect(shortCandidates(hooked, {}, { count: 2, targetMs: 17_000, maxMs: 17_000, minMs: 17_000 }).map((c) => [c.startMs, c.score])).toEqual([[67_500, 33.2], [0, 18.2]]);
  });
  it('stops one sentence early rather than pass maxMs', () => {
    const p = film([120_000], [[0, 20_000, '긴 문장 하나.'], [20_100, 30_000, '둘.'], [30_100, 70_000, '아주 긴 셋.'], [70_100, 90_000, '넷.']]);
    // from 0: 20 s, 30 s, then 70 s would pass 60 s => 30 s. From 20100: 49.9 s reaches the target.
    expect(spans(shortCandidates(p, {}, { count: 20 })).sort((a, b) => a[0]! - b[0]!)).toEqual([[0, 30_000], [20_100, 70_000], [70_100, 90_000]]);
    const long = film([120_000], [[0, 61_000, '너무 긴 문장.'], [61_100, 80_000, '둘.']]);
    expect(spans(shortCandidates(long, {}, { count: 20 }))).toEqual([[61_100, 80_000]]);
  });
  it('no captions, no evidence: fixed target windows; the one that ends the sequence ranks first', () => {
    expect(shortCandidates(film([100_000]))).toEqual([
      { startMs: 70_000, endMs: 100_000, score: 15, reasons: ['일정 길이 구간', '끝에 쉼'] },
      { startMs: 0, endMs: 35_000, score: 10, reasons: ['일정 길이 구간'] },
      { startMs: 35_000, endMs: 70_000, score: 10, reasons: ['일정 길이 구간'] },
    ]);
  });
  it('no captions: windows run from the end of one silence to the start of a later one', () => {
    const e: ShortEvidence = { silence: [
      { clipId: 'c1', ranges: [{ startMs: 48_000, endMs: 49_500 }, { startMs: 80_000, endMs: 80_200 }] },
      { clipId: 'c0', ranges: [{ startMs: 9000, endMs: 10_000 }, { startMs: 20_000, endMs: 21_000 }] },
    ] };
    expect(shortCandidates(film([40_000, 60_000]), e, { count: 20 })).toEqual([
      { startMs: 0, endMs: 48_000, score: 16, reasons: ['무음 사이 구간', '끝에 쉼'] },
      { startMs: 49_500, endMs: 100_000, score: 15, reasons: ['무음 사이 구간', '끝에 쉼'] },
    ]);
  });
  it('a sequence shorter than minMs is one whole candidate from 5 s up, else nothing', () => {
    expect(shortCandidates(film([12_000]))).toEqual([{ startMs: 0, endMs: 12_000, score: 15, reasons: ['전체 길이', '끝에 쉼'] }]);
    expect(spans(shortCandidates(film([5000])))).toEqual([[0, 5000]]);
    expect(shortCandidates(film([4999]))).toEqual([]);
    expect(shortCandidates({ ...film([4999]), clips: [] })).toEqual([]);
    expect(spans(shortCandidates(film([14_999], [[0, 1000, '여러분 3번?']])))).toEqual([[0, 14_999]]);
    expect(spans(shortCandidates(film([15_000])))).toEqual([[0, 15_000]]);
  });
  it('ignores malformed evidence and options, and rejects an invalid project', () => {
    const p = steady([60_000]);
    const good = shortCandidates(p);
    const junk = { silence: [null, { clipId: 'x' }, { clipId: 'c0', ranges: [{ startMs: Number.NaN, endMs: 5 }, null, { startMs: 9, endMs: 3 }] }], loudness: [null, { clipId: 'c0', integratedLufs: Number.NaN }, { clipId: 7, integratedLufs: -3 }] } as unknown as ShortEvidence;
    expect(shortCandidates(p, junk)).toEqual(good);
    expect(shortCandidates(p, undefined, { count: Number.NaN, minMs: -5, maxMs: Infinity, targetMs: 'x' as never })).toEqual(shortCandidates(p, {}, { minMs: 1000 }));
    expect(shortCandidates(p, null as never, null as never)).toEqual(good);
    expect(shortCandidates({ ...p, title: '' })).toEqual([]);
    expect(shortCandidates(p, {}, { count: 0 })).toHaveLength(1);
    expect(shortCandidates(p, {}, { count: 99, targetMs: 15_000, minMs: 1000 }).length).toBeLessThanOrEqual(20);
  });
});

describe('properties over random projects', () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  const WORDS = ['하지만', '여러분', '3번', '그리고', '정말', 'you', 'never', '컷', '편집', '안녕하세요', '구독', '왜', '될까요?', '끝.', '네!', 'so', '그게'];
  function random() {
    const lengths = Array.from({ length: 1 + rnd(6) }, () => 200 + rnd(rnd(4) ? 60_000 : 4000));
    const total = lengths.reduce((a, b) => a + b, 0);
    const caps: [number, number, string][] = [];
    let at = 0, edge = 0;
    for (const length of lengths) {
      let t = at + rnd(800);
      while (rnd(12) && rnd(5) !== 0 ? t + 400 < at + length : false) {
        const end = Math.min(at + length, t + 300 + rnd(4000));
        caps.push([t, end, Array.from({ length: 1 + rnd(6) }, () => WORDS[rnd(WORDS.length)]).join(' ')]);
        t = end + (rnd(3) ? rnd(300) : 600 + rnd(3000));
      }
      at += length;
      edge = at;
    }
    const p = film(lengths, rnd(6) ? caps : []);
    const evidence: ShortEvidence = {
      ...(rnd(3) ? { silence: p.clips.map((c) => ({ clipId: c.id, ranges: Array.from({ length: rnd(5) }, () => { const a = rnd(edge + 2000) - 1000; return { startMs: a, endMs: a + rnd(3000) }; }) })) } : {}),
      ...(rnd(3) ? { loudness: p.clips.map((c) => ({ clipId: c.id, integratedLufs: rnd(5) ? -30 + rnd(250) / 10 : null })) } : {}),
    };
    const opts: ShortOptions = rnd(3) ? {} : { count: 1 + rnd(8), minMs: 1000 + rnd(20_000), maxMs: 5000 + rnd(80_000), targetMs: 2000 + rnd(50_000) };
    return { p: freeze(p), evidence: freeze(evidence), opts: freeze(opts), total };
  }
  it('500 cases: stable, inside the sequence, bounded lengths, sorted, never overlapping by more than 1/3', () => {
    let nonEmpty = 0, multi = 0;
    for (let i = 0; i < 500; i++) {
      const { p, evidence, opts, total } = random();
      expect(validateEditorProjectShape(p)).toBe(true);
      const list = shortCandidates(p, evidence, opts);
      expect(JSON.stringify(shortCandidates(structuredClone(p), structuredClone(evidence), structuredClone(opts)))).toBe(JSON.stringify(list));
      const min = opts.minMs ?? 15_000, max = Math.max(min, opts.maxMs ?? 60_000);
      expect(list.length).toBeLessThanOrEqual(opts.count ?? 3);
      if (total < 5000 && total < min) expect(list).toEqual([]);
      if (total >= min) expect(list.length).toBeGreaterThan(0);
      if (list.length) nonEmpty++;
      if (list.length > 1) multi++;
      list.forEach((c, k) => {
        expect(Number.isSafeInteger(c.startMs) && Number.isSafeInteger(c.endMs)).toBe(true);
        expect(c.startMs).toBeGreaterThanOrEqual(0);
        expect(c.endMs).toBeGreaterThan(c.startMs);
        expect(c.endMs).toBeLessThanOrEqual(total);
        if (total < min) expect([c.startMs, c.endMs, list.length]).toEqual([0, total, 1]);
        else {
          expect(c.endMs - c.startMs).toBeGreaterThanOrEqual(min);
          expect(c.endMs - c.startMs).toBeLessThanOrEqual(max);
        }
        expect(c.score).toBeGreaterThanOrEqual(0);
        expect(c.score).toBeLessThanOrEqual(SHORT_SCORE_MAX);
        expect(Math.abs(c.score * 10 - Math.round(c.score * 10))).toBeLessThan(1e-9);
        expect(c.reasons.every((r) => /[가-힣]/.test(r) && r.length <= 12)).toBe(true);
        expect(new Set(c.reasons).size).toBe(c.reasons.length);
        const prev = list[k - 1];
        if (prev) expect(prev.score > c.score || (prev.score === c.score && prev.startMs <= c.startMs)).toBe(true);
        for (const other of list.slice(0, k)) {
          const shared = Math.max(0, Math.min(c.endMs, other.endMs) - Math.max(c.startMs, other.startMs));
          expect(shared * 3).toBeLessThanOrEqual(Math.min(c.endMs - c.startMs, other.endMs - other.startMs));
        }
        const short = makeShort(p, c);
        expect(short).not.toBe(p);
        expect(validateEditorProjectShape(short)).toBe(true);
        expect(durationOf(short)).toBe(c.endMs - c.startMs);
      });
    }
    expect(nonEmpty).toBeGreaterThan(300);
    expect(multi).toBeGreaterThan(80);
  });
  it('with captions every candidate edge is a sentence edge', () => {
    for (let i = 0; i < 200; i++) {
      const { p, evidence, opts } = random();
      const sentences = shortSentences(p);
      const list = shortCandidates(p, evidence, opts);
      if (!list.length || /구간|전체/.test(list[0]!.reasons[0] ?? '')) continue;
      for (const c of list) {
        expect(sentences.some((s) => s.startMs === c.startMs)).toBe(true);
        expect(sentences.some((s) => s.endMs === c.endMs)).toBe(true);
      }
    }
  });
});

describe('makeShort', () => {
  // a: seq [0,10000) src 1000..11000   b: seq [10000,20000) src 0..10000
  const P: EditorProject = freeze({
    version: 1, title: '긴 영상', aspect: '16:9', muted: false,
    clips: [
      { id: 'a', assetId: 'va', inMs: 1000, outMs: 11_000, framing: { zoom: 1.5, x: 0.2, y: 0.5 }, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 400, clean: 'light' } },
      { id: 'b', assetId: 'vb', inMs: 0, outMs: 10_000 },
    ],
    captions: [
      { id: 'k1', clipId: 'a', startMs: 2000, endMs: 3000, text: '앞' }, // seq 1000..2000
      { id: 'k2', clipId: 'a', startMs: 4500, endMs: 6000, text: '걸침' }, // seq 3500..5000
      { id: 'k3', clipId: 'b', startMs: 1000, endMs: 2000, text: '안' }, // seq 11000..12000
      { id: 'k4', clipId: 'b', startMs: 7000, endMs: 9000, text: '뒤' }, // seq 17000..19000
    ],
    graphics: [{ id: 'g1', clipId: 'b', kind: 'lower-third', text: '이름', startMs: 500, endMs: 3000 }], // seq 10500..13000
    markers: [{ id: 'm1', clipId: 'a', atMs: 2000, label: '밖' }, { id: 'm2', clipId: 'b', atMs: 4000, label: '안' }], // seq 1000, 14000
    loudness: { targetLufs: -14 },
    music: [
      { id: 'mu1', assetId: 'song', startMs: 0, inMs: 2000, outMs: 8000, gainDb: -18, fadeInMs: 1000, fadeOutMs: 1500, duck: true }, // seq 0..6000
      { id: 'mu2', assetId: 'song', startMs: 12_000, inMs: 0, outMs: 30_000, fadeOutMs: 3000 }, // seq 12000..20000 (clamped)
      { id: 'mu3', assetId: 'song', startMs: 6000, inMs: 0, outMs: 500 }, // seq 6000..6500
    ],
  });
  it('keeps only the range, turns 9:16, carries what is attached and retitles', () => {
    const s = makeShort(P, { startMs: 4000, endMs: 16_000 });
    expect(validateEditorProjectShape(s)).toBe(true);
    expect(s).toMatchObject({ version: 1, title: '긴 영상 · 쇼츠', aspect: '9:16', muted: false, loudness: { targetLufs: -14 } });
    expect(s.clips).toEqual([
      { id: 'a', assetId: 'va', inMs: 5000, outMs: 11_000, framing: { zoom: 1.5, x: 0.2, y: 0.5 }, audio: { gainDb: -3, fadeInMs: 500, fadeOutMs: 400, clean: 'light' } },
      { id: 'b', assetId: 'vb', inMs: 0, outMs: 6000 },
    ]);
    expect(durationOf(s)).toBe(12_000);
    expect(sequenceCaptions(s).map((c) => [c.id, c.seqStartMs, c.seqEndMs])).toEqual([['k2', 0, 1000], ['k3', 7000, 8000]]);
    expect(sequenceGraphics(s).map((g) => [g.id, g.seqStartMs, g.seqEndMs])).toEqual([['g1', 6500, 9000]]);
    expect(sequenceMarkers(s).map((m) => [m.id, m.seqMs])).toEqual([['m2', 10_000]]);
  });
  it('trims music to the range and moves it to the new zero; fades are clamped to what is left', () => {
    const s = makeShort(P, { startMs: 4000, endMs: 16_000 });
    expect(s.music).toEqual([
      { id: 'mu1', assetId: 'song', startMs: 0, inMs: 6000, outMs: 8000, gainDb: -18, duck: true, fadeInMs: 1000, fadeOutMs: 1000 },
      { id: 'mu3', assetId: 'song', startMs: 2000, inMs: 0, outMs: 500 },
      { id: 'mu2', assetId: 'song', startMs: 8000, inMs: 0, outMs: 4000, fadeOutMs: 3000 },
    ]);
    expect(sequenceMusic(s).map((m) => [m.id, m.seqStartMs, m.seqEndMs])).toEqual([['mu1', 0, 2000], ['mu3', 2000, 2500], ['mu2', 8000, 12_000]]);
    const none = makeShort(P, { startMs: 6500, endMs: 12_000 });
    expect(Object.keys(none)).not.toContain('music');
    expect(validateEditorProjectShape(none)).toBe(true);
    const { music: _m, ...bare } = P;
    expect(Object.keys(makeShort(bare, { startMs: 0, endMs: 5000 }))).toEqual(Object.keys(bare));
  });
  it('title and zoom options', () => {
    expect(makeShort(P, { startMs: 0, endMs: 5000 }, { title: '  훅  제목 ' }).title).toBe('훅 제목 · 쇼츠');
    expect(makeShort({ ...P, title: 'x'.repeat(160) }, { startMs: 0, endMs: 5000 }).title).toBe(`${'x'.repeat(155)} · 쇼츠`);
    expect(makeShort(P, { startMs: 0, endMs: 5000 }, { title: '   ' }).title).toBe('긴 영상 · 쇼츠');
    const framings = (zoom?: number) => makeShort(P, { startMs: 4000, endMs: 16_000 }, { zoom }).clips.map((c) => c.framing);
    expect(framings()).toEqual([{ zoom: 1.5, x: 0.2, y: 0.5 }, undefined]);
    expect(framings(1.78)).toEqual([{ zoom: 1.78, x: 0.5, y: 0.5 }, { zoom: 1.78, x: 0.5, y: 0.5 }]);
    expect(framings(9)).toEqual([{ zoom: 2.5, x: 0.5, y: 0.5 }, { zoom: 2.5, x: 0.5, y: 0.5 }]);
    expect(framings(1)).toEqual([undefined, undefined]);
    expect(framings(Number.NaN)).toEqual(framings());
  });
  it('the whole sequence is allowed; invalid input returns the same object; input is never mutated', () => {
    const before = JSON.stringify(P);
    const whole = makeShort(P, { startMs: 0, endMs: 20_000 });
    expect(whole.clips).toEqual(P.clips);
    expect(whole.music).toEqual(sequenceMusic(P).map(({ seqStartMs: _a, seqEndMs: _b, ...m }) => m));
    expect(whole.aspect).toBe('9:16');
    for (const range of [{ startMs: 5, endMs: 5 }, { startMs: 9, endMs: 3 }, { startMs: -1, endMs: 5 }, { startMs: 0, endMs: 20_001 }, { startMs: 0.5, endMs: 9 }, null as never])
      expect(makeShort(P, range)).toBe(P);
    const broken = { ...P, title: '' };
    expect(makeShort(broken, { startMs: 0, endMs: 5000 })).toBe(broken);
    expect(JSON.stringify(P)).toBe(before);
    expect(JSON.stringify(makeShort(P, { startMs: 4000, endMs: 16_000 }))).toBe(JSON.stringify(makeShort(structuredClone(P), { startMs: 4000, endMs: 16_000 })));
  });
});
