import { useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { type EditorCaption, type EditorProject } from '../../../../contracts/editor.ts';
import { mapSubtitleCues, readSubtitle, type SubtitleCue, type SubtitleFormat } from './chatCaptionImport.ts';
import { MEDIA_ACCEPT } from './ToolsPanel.tsx';
import { useTheiaLocale } from './theiaLocale.ts';
import './chat-attachments.css';

export type ChatImportProps = {
  /** The same local library/timeline importer as the media bin; only return names of confirmed imports. */
  onImportChatMedia?: (files: File[], projectId: string) => Promise<{ added: string[]; errors: string[] }>;
  /** Apply exactly the reviewed base, or throw if the session, sequence, or edit lock changed. */
  onImportChatCaptions?: (base: EditorProject, captions: EditorCaption[], projectId: string) => Promise<void>;
};
export type ChatFileDrop = { drop: (files: File[]) => void; disabled: boolean };
type Track = { name: string; cues: SubtitleCue[] };
const MAX_QUEUE = 8;
const why = (e: unknown) => e instanceof Error ? e.message : String(e);
const media = (file: File) => /^(?:video|audio)\//i.test(file.type) || /\.(?:mov|mkv|webm|m4v|mp4|mp3|m4a|wav|aac|flac|ogg|oga|opus|aif|aiff|avi|mpeg|mpg)$/i.test(file.name);
const format = (file: File): SubtitleFormat | null => /\.srt$/i.test(file.name) ? 'srt' : /\.vtt$/i.test(file.name) || file.type === 'text/vtt' ? 'vtt' : null;
const time = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;

/** Key this boundary by projectId. Local Files are never stored or exposed to mention serialization, skills,
 * crew, or context grants. Only parsed cues wait for a clip, and only in this mounted session. */
export function ChatAttachments({ dropRef, project, projectId, disabled, onImportChatMedia, onImportChatCaptions, children }: ChatImportProps & {
  dropRef: Ref<ChatFileDrop>; project: EditorProject; projectId: string; disabled: boolean; children: (pick: () => void, disabled: boolean) => ReactNode;
}) {
  const { t, locale } = useTheiaLocale();
  const input = useRef<HTMLInputElement>(null), lock = useRef(false);
  const [queue, setQueue] = useState<Track[]>([]), [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]), [notice, setNotice] = useState('');
  const track = queue[0], unavailable = disabled || busy || (!onImportChatMedia && !onImportChatCaptions);
  const preview = useMemo(() => {
    if (!track) return null;
    try { return { captions: mapSubtitleCues(project, track.cues), error: '' }; }
    catch (e) { return { captions: null, error: why(e) }; }
  }, [project, track, locale]);

  async function attach(files: File[]) {
    if (!files.length) return;
    if (lock.current || unavailable) { setErrors([t('지금은 가져올 수 없습니다. 현재 작업이 끝나면 다시 선택하세요.', 'Cannot import right now. Select the files again when the current edit finishes.')]); return; }
    lock.current = true; setBusy(true); setErrors([]); setNotice('');
    const mediaFiles: File[] = [], subs: [File, SubtitleFormat][] = [], problems: string[] = [];
    try {
      for (const file of files) {
        const ext = format(file);
        if (ext && onImportChatCaptions && subs.length + queue.length < MAX_QUEUE) subs.push([file, ext]);
        else if (ext) problems.push(`${file.name}: ${t('자막 대기열을 비운 뒤 다시 선택하세요.', 'Clear the subtitle queue and select this file again.')}`);
        else if (media(file) && onImportChatMedia) mediaFiles.push(file);
        else problems.push(`${file.name}: ${t('지원하지 않는 파일입니다. 영상, 오디오, SRT 또는 VTT를 선택하세요.', 'Unsupported file. Choose video, audio, SRT or VTT.')}`);
      }
      // Start the media import on the captured session before any async file reads. Subtitle timing is mapped
      // against the actual updated project prop, never an assumed media duration or the order of selection.
      if (mediaFiles.length && onImportChatMedia) {
        try {
          const result = await onImportChatMedia(mediaFiles, projectId);
          problems.push(...result.errors);
          if (result.added.length) setNotice(t(`가져옴: ${result.added.join(', ')} (영상: 타임라인 · 오디오: 라이브러리)`, `Imported: ${result.added.join(', ')} (video: timeline; audio: library)`));
        } catch (e) { problems.push(why(e)); }
      }
      const tracks: Track[] = [];
      for (const [file, ext] of subs) {
        try { tracks.push({ name: file.name, cues: await readSubtitle(file, ext) }); }
        catch (e) { problems.push(`${file.name}: ${why(e)}`); }
      }
      if (tracks.length) setQueue(q => [...q, ...tracks]);
      setErrors(problems);
    } finally { lock.current = false; setBusy(false); }
  }
  // Both the whole thread and the native picker enter the same validation/locking path.
  useImperativeHandle(dropRef, () => ({ drop: files => { void attach(files); }, disabled: unavailable }));

  async function apply() {
    if (lock.current || unavailable || !preview?.captions || !track || !onImportChatCaptions) return;
    lock.current = true; setBusy(true);
    try {
      await onImportChatCaptions(project, preview.captions, projectId);
      setNotice(t(`적용됨: ${track.name} · 자막 ${preview.captions.length}개`, `Applied: ${track.name} · ${preview.captions.length} captions`));
      setQueue(q => q.slice(1));
    } catch (e) { setErrors([why(e)]); } finally { lock.current = false; setBusy(false); }
  }
  return <div className="ch-composer" data-testid="chat-composer">
    <input id="chat-attachment-files" data-testid="chat-attachment-files" aria-label={t('영상, 오디오 또는 자막 파일', 'Video, audio or subtitle files')} ref={input} type="file" accept={`${MEDIA_ACCEPT},.srt,.vtt,text/vtt`} multiple hidden disabled={unavailable}
      onChange={e => { const files = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; void attach(files); }} />
    {(busy || notice || errors.length > 0 || track) && <div className="ch-file-panel" data-testid="chat-file-panel">
      {busy && <span role="status">{t('파일 가져오는 중…', 'Importing files…')}</span>}
      {notice && <span role="status" data-testid="chat-file-notice">{notice}</span>}
      {errors.length > 0 && <div role="alert" data-testid="chat-file-errors">{errors.map((message, i) => <div key={i}>{message}</div>)}</div>}
      {(notice || errors.length > 0) && <button type="button" className="ch-link" onClick={() => { setErrors([]); setNotice(''); }}>{t('알림 닫기', 'Dismiss notice')}</button>}
      {track && <section data-testid="chat-subtitle-preview" aria-label={t('자막 미리보기', 'Subtitle preview')}>
        <strong>{track.name}</strong> · {t(`자막 ${track.cues.length}개`, `${track.cues.length} cues`)}{queue.length > 1 && ` (+${queue.length - 1})`}
        <div>{t('타임라인 시작 기준 · 텍스트만', 'From sequence start · plain text')}</div>
        <ol>{track.cues.slice(0, 3).map(c => <li key={c.startMs}><span>{time(c.startMs)} ~ {time(c.endMs)}</span> {c.text}</li>)}</ol>
        {track.cues.length > 3 && <small>{t(`외 ${track.cues.length - 3}개`, `and ${track.cues.length - 3} more`)}</small>}
        {preview?.error ? <p role="status">{preview.error}</p> : project.captions.length > 0 && <p>{t(`기존 자막 ${project.captions.length}개와 연결된 번역을 교체합니다.`, `Replaces ${project.captions.length} existing captions and their translations.`)}</p>}
        <div className="ch-actions"><button type="button" className="ch-btn" data-testid="chat-subtitle-cancel" disabled={busy} onClick={() => setQueue(q => q.slice(1))}>{t('취소', 'Cancel')}</button>
          <button type="button" className="ch-btn" data-testid="chat-subtitle-apply" disabled={unavailable || !preview?.captions || !onImportChatCaptions} onClick={apply}>{project.captions.length ? t('자막 교체', 'Replace captions') : t('자막 적용', 'Apply captions')}</button></div>
      </section>}
    </div>}
    {children(() => input.current?.click(), unavailable)}
  </div>;
}
