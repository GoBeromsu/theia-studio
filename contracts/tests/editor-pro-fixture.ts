import type { EditorProject } from '../editor.ts';
import type { CommandContext } from '../editor-commands.ts';

/** Deterministic pseudo-random numbers for property tests (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const freeze = <T>(v: T): T => {
  if (v && typeof v === 'object') {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
export const ctx: CommandContext = freeze({ assets: { aa: { durationMs: 10_000 }, bb: { durationMs: 9000 } } });
/** A project that uses every stage-4 field. a: seq [0,3000)  b: seq [3000,5000). */
export const pro = (): EditorProject => ({
  version: 1, title: 'pro', aspect: '16:9', muted: false,
  clips: [
    {
      id: 'a', assetId: 'aa', inMs: 1000, outMs: 4000,
      audio: { gainDb: -3, fadeInMs: 300, fadeOutMs: 200, fx: { hpfHz: 80, presenceDb: 2, deEss: 0.4, comp: { thresholdDb: -18, ratio: 3, attackMs: 5, releaseMs: 80, makeupDb: 2 } } },
      grade: { exposure: 0.5, contrast: 10, saturation: -20 }, look: 'warm-film', videoFade: { inMs: 500, outMs: 400 },
    },
    { id: 'b', assetId: 'bb', inMs: 7000, outMs: 9000 },
  ],
  captions: [
    { id: 'cap1', clipId: 'a', startMs: 1500, endMs: 3500, text: '가운데를 지나는 자막' }, // seq 500..2500
    { id: 'cap2', clipId: 'b', startMs: 7000, endMs: 7400, text: '두 번째 자막' }, // seq 3000..3400
  ],
  master: { limiterDb: -1, widthPct: 120 },
  overlays: [
    { id: 'ov1', assetId: 'bb', lane: 2, startMs: 500, inMs: 0, outMs: 2000, x: 0.8, y: 0.2, scale: 0.3, fadeInMs: 200 }, // seq 500..2500
    { id: 'ov2', assetId: 'aa', lane: 3, startMs: 4000, inMs: 1000, outMs: 4000, x: 0.5, y: 0.5, scale: 1, opacity: 0.5, muted: true }, // seq 4000..7000, past the end
  ],
  captionStyle: { preset: 'creator-bold', sizePct: 6 },
  translations: { en: { cap1: 'A caption across the middle', cap2: 'Second caption' }, ja: { cap1: '真ん中の字幕' } },
  captionLang: 'en',
  style: { graphics: ['title', 'lower-third'], graphicStyle: 'bold', edit: ['jump-cut'], density: 'sparse' },
});
/** One project per earlier stage, exactly as those stages saved them. */
export const legacy = (): EditorProject[] => [
  { version: 1, title: 'v1', aspect: '9:16', muted: true, clips: [{ id: 'x', assetId: 'aa', inMs: 0, outMs: 900 }], captions: [{ id: 'y', clipId: 'x', startMs: 0, endMs: 900, text: 'hi' }] },
  {
    version: 1, title: 'stage 1', aspect: '16:9', muted: false,
    clips: [{ id: 'x', assetId: 'aa', inMs: 0, outMs: 900, framing: { zoom: 1.5, x: 0.5, y: 0.5 }, audio: { gainDb: -3, muted: true, fadeInMs: 100 } }],
    captions: [], graphics: [{ id: 'g', clipId: 'x', kind: 'title', text: 'T', startMs: 0, endMs: 500 }],
    markers: [{ id: 'm', clipId: 'x', atMs: 10, label: 'here' }], loudness: { targetLufs: -14 },
  },
  {
    version: 1, title: 'stage 3', aspect: '1:1', muted: false,
    clips: [{ id: 'x', assetId: 'aa', inMs: 0, outMs: 900, audio: { clean: 'strong' } }],
    captions: [{ id: 'y', clipId: 'x', startMs: 0, endMs: 900, text: 'hi' }],
    graphics: [{ id: 'g', clipId: 'x', kind: 'hook', text: 'T', startMs: 0, endMs: 500, style: 'bold' }],
    music: [{ id: 'mu', assetId: 'bb', startMs: 0, inMs: 0, outMs: 900, gainDb: -18, duck: true }],
  },
];
