import { clipAt, durationOf, validateEditorProjectShape, type EditorCaption, type EditorProject } from '../../../../contracts/editor.ts';
import { MIN_OVERLAY_FRAGMENT_MS } from '../../../../contracts/editor-range.ts';
import { tr } from './theiaLocale.ts';

export type SubtitleCue = { startMs: number; endMs: number; text: string };
export type SubtitleFormat = 'srt' | 'vtt';
const MAX_CUES = 5000, MAX_TEXT = 2000, MAX_BYTES = 2 * 1024 * 1024;
const bad = (ko: string, en: string): never => { throw new Error(tr(ko, en)); };

/** Wall-clock times refer to the edited sequence, not the original asset or the playhead. */
function stamp(raw: string, format: SubtitleFormat): number {
  const match = (format === 'vtt' ? /^(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})$/ : /^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})$/).exec(raw);
  if (!match || Number(match[2]) >= 60 || Number(match[3]) >= 60) return NaN;
  return ((Number(match[1] || 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4]);
}

export function parseSubtitleText(raw: string, format: SubtitleFormat): SubtitleCue[] {
  const blocks = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[\t ]*\n+/);
  if (format === 'vtt') {
    const header = blocks.shift() || '';
    if (!/^WEBVTT(?:[ \t][^\n]*)?(?:\n[^\n]*)*$/.test(header) || header.includes('-->') || /X-TIMESTAMP-MAP/i.test(header))
      bad('WEBVTT 헤더와 타임라인 기준 시각이 필요합니다.', 'Expected a WEBVTT header and sequence-relative times (no timestamp map).');
  }
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    if (format === 'vtt' && /^(?:NOTE(?:\s|$)|(?:STYLE|REGION)(?:\n|$))/.test(block)) continue;
    const lines = block.split('\n');
    if (!lines[0]?.includes('-->') && (format === 'vtt' || /^\d+$/.test(lines[0]?.trim() || ''))) lines.shift();
    const timing = /^(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t]+(.+))?$/.exec((lines.shift() || '').trim());
    const startMs = stamp(timing?.[1] || '', format), endMs = stamp(timing?.[2] || '', format);
    const n = cues.length + 1;
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || endMs <= startMs || endMs > 86_400_000 || (timing?.[3] && format !== 'vtt') || lines.some(l => l.includes('-->')))
      bad(`${n}번째 자막의 시각을 확인하세요.`, `Check the timing of cue ${n}.`);
    // Plain text import. Ignore VTT presentation tags/inline timing, never render subtitle HTML.
    const text = lines.join('\n').replace(/<\/?(?:b|i|u|ruby|rt|font|v|lang|c)(?:[.\s][^<>]*)?>|<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/gi, '')
      .replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (_, k: string) => ({ amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' })[k]!).trim();
    if (!text || text.length > MAX_TEXT || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))
      bad(`${n}번째 자막에는 1~2000자의 텍스트가 필요합니다.`, `Cue ${n} needs 1 to 2000 characters of plain text.`);
    cues.push({ startMs, endMs, text });
    if (n > MAX_CUES) bad('자막은 최대 5000개까지 가져올 수 있습니다.', 'The caption limit is 5000.');
  }
  if (!cues.length) bad('자막이 없습니다.', 'No caption cues were found.');
  cues.sort((a, b) => a.startMs - b.startMs);
  if (cues.some((cue, i) => i > 0 && cues[i - 1]!.endMs > cue.startMs)) bad('시간이 겹치는 자막은 가져올 수 없습니다.', 'Overlapping cues are not supported.');
  return cues;
}

export async function readSubtitle(file: File, format: SubtitleFormat) {
  if (file.size > MAX_BYTES) bad('자막 파일은 2 MiB 이하여야 합니다.', 'Subtitle files must be 2 MiB or smaller.');
  const bytes = await file.arrayBuffer();
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return bad('UTF-8로 저장한 자막 파일을 선택하세요.', 'Choose a subtitle file saved as UTF-8.'); }
  return parseSubtitleText(text, format);
}

/** One cue can span several trimmed or repeated clip instances. Split on every actual cut, atomically reject
 * any timing that cannot be represented by the editor, rather than clipping or silently dropping speech. */
export function mapSubtitleCues(project: EditorProject, cues: readonly SubtitleCue[]): EditorCaption[] {
  const total = durationOf(project), mapped: EditorCaption[] = [];
  if (!total) bad('먼저 이 세션의 타임라인에 영상을 추가하세요.', 'Add a video to this session’s timeline first.');
  for (const [i, cue] of cues.entries()) {
    if (cue.endMs > total) bad(`${i + 1}번째 자막이 영상 길이를 넘습니다. 영상을 추가하거나 시각을 수정하세요.`, `Cue ${i + 1} extends beyond the sequence. Add footage or adjust its time.`);
    let pos = cue.startMs;
    while (pos < cue.endMs) {
      const here = clipAt(project, pos)!;
      const end = Math.min(cue.endMs, here.offsetMs + here.clip.outMs - here.clip.inMs);
      if (end - pos < MIN_OVERLAY_FRAGMENT_MS) bad(`${i + 1}번째 자막이 컷 경계에서 한 프레임보다 짧습니다. 시각을 수정하세요.`, `Cue ${i + 1} is shorter than one frame in a clip. Adjust its timing.`);
      mapped.push({ id: crypto.randomUUID(), clipId: here.clip.id, startMs: here.sourceMs, endMs: here.sourceMs + end - pos, text: cue.text });
      if (mapped.length > MAX_CUES) bad('컷 경계로 나눈 자막이 5000개를 넘습니다.', 'More than 5000 captions after splitting at cuts.');
      pos = end;
    }
  }
  return mapped;
}

export function withImportedCaptions(base: EditorProject, captions: EditorCaption[]): EditorProject {
  const { translations: _old, captionLang: _lang, ...rest } = base;
  const next = { ...rest, captions };
  if (!captions.length || !validateEditorProjectShape(next)) bad('자막을 적용할 수 없습니다. 타임라인과 시각을 확인하세요.', 'Cannot apply captions. Check the timeline and cue timing.');
  return next;
}
