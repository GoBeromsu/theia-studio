import { describe, expect, it } from 'vitest';
import { sequenceCaptions, validateEditorProjectShape, type EditorProject } from '../../../../contracts/editor.ts';
import { mapSubtitleCues, parseSubtitleText, readSubtitle, withImportedCaptions } from './chatCaptionImport.ts';

const base: EditorProject = { version: 1, title: 'test', aspect: '16:9', muted: false, clips: [
  { id: 'cut1', assetId: 'same', inMs: 900, outMs: 1900 }, { id: 'cut2', assetId: 'same', inMs: 500, outMs: 2500 },
], captions: [{ id: 'old', clipId: 'cut2', startMs: 550, endMs: 900, text: 'old' }], captionLang: 'en', translations: { en: { old: 'previous' } } };
const srt = '\uFEFF1\r\n00:00:00,500 --> 00:00:01,500\r\n한 줄\r\n두 줄\r\n\r\n2\r\n00:00:02,500 --> 00:00:03,000\r\n끝\r\n';
const vtt = 'WEBVTT example\n\nNOTE ignored\na note\n\nSTYLE\n::cue { color: red }\n\ncue-name\n00:00.000 --> 00:01.000 align:start\n<v Narrator><b>One</b> &amp; two\n';
describe('local subtitle attachments', () => {
  it('maps ordered sequence times to each trimmed clip instance, including exact cuts and end of sequence', () => {
    const cues = parseSubtitleText(srt, 'srt'), captions = mapSubtitleCues(base, cues), next = withImportedCaptions(base, captions);
    expect(captions.map(c => [c.clipId, c.startMs, c.endMs, c.text])).toEqual([
      ['cut1', 1400, 1900, '한 줄\n두 줄'], ['cut2', 500, 1000, '한 줄\n두 줄'], ['cut2', 2000, 2500, '끝'],
    ]);
    expect(sequenceCaptions(next).map(c => [c.seqStartMs, c.seqEndMs])).toEqual([[500, 1000], [1000, 1500], [2500, 3000]]);
    expect(validateEditorProjectShape(next)).toBe(true); expect(next.translations).toBeUndefined(); expect(next.captionLang).toBeUndefined();
    expect(base.translations).toEqual({ en: { old: 'previous' } }); expect(next.clips).toBe(base.clips);
  });
  it('reads UTF-8 WebVTT identifiers, NOTE, STYLE, cue positioning, entities and inline tags as plain text', async () => {
    expect(await readSubtitle(new File([vtt], 'sample.vtt'), 'vtt')).toEqual([{ startMs: 0, endMs: 1000, text: 'One & two' }]);
  });
  it.each(['', 'nothing', '1\n00:00:00,002 --> 00:00:00,001\nx', '1\n00:00:00,000 --> 00:61:05,000\nx', '00:00:00,000 --> 00:00:01,000\n', '00:00:00,000 --> 00:00:01,000\na\n2\n00:00:02,000 --> 00:00:03,000\nb', '00:00:00,000 --> 00:00:02,000\na\n\n00:00:01,000 --> 00:00:03,000\nb', '00:00:00,000 --> 00:00:02,000\n' + 'x'.repeat(2001)])('rejects invalid SRT without a partial result: %#', raw => { expect(() => parseSubtitleText(raw, 'srt')).toThrow(); });
  it('rejects unsupported clock maps, missing headers, non-UTF-8, oversized input', async () => {
    for (const raw of [vtt.replace('WEBVTT', 'oops'), vtt.replace('example', '\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000')]) expect(() => parseSubtitleText(raw, 'vtt')).toThrow();
    await expect(readSubtitle(new File([Uint8Array.of(0xff)], 'bad.srt'), 'srt')).rejects.toThrow();
    await expect(readSubtitle(new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'huge.srt'), 'srt')).rejects.toThrow();
  });
  it('never clamps or discards an unsupported fragment or mutates the old track', () => {
    const cue = { startMs: 990, endMs: 1500, text: 'example' };
    expect(() => mapSubtitleCues(base, [cue])).toThrow(); expect(() => mapSubtitleCues({ ...base, clips: [] }, [cue])).toThrow();
    expect(() => mapSubtitleCues(base, [{ ...cue, startMs: 2500, endMs: 3001 }])).toThrow(); expect(base.captions[0]?.id).toBe('old');
  });
});
