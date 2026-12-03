import { choiceUrl, parseChoice, type ThumbChoiceView } from './ThumbnailResults.tsx';
import { useTheiaLocale } from './theiaLocale.ts';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Download, HardDriveUpload, ImageUp, Loader2, PanelLeft, PanelRight, RefreshCw } from 'lucide-react';
import { durationOf, type CaptionLang, type EditorProject } from '../../../../contracts/editor.ts';
import type { RenderCapabilities } from './studioShared.ts';
import {
  LOUDNESS_OPTIONS, interchangeUrl, loudnessFromValue, loudnessToValue, projectLoudness,
  outputGeometry, pollRender, readStored, responseError, receiptVsMode, restore, snapshotSource, storageKey, validReceipt, writeStored,
  type LoudnessTarget, type PublishMode, type Receipt, type RenderStatus,
} from './exportLogic.ts';
import './theme.ts'; // applies the stored theme on load, wherever the dialog's host mounts
import { Button, Checkbox, Dialog, DialogBody, DialogContent, DialogSection, Field, IconButton, Input, Segmented, Select, Skeleton, Textarea, Tip, cn, toast } from './ui/index.ts';
import './export-dialog.css';
import {PublicVisibility} from './PublicVisibility.tsx';

const JSON_HEADERS = { 'content-type': 'application/json', 'x-studio-client': 'web' };
const store = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};
export type Channel = { channelId: string; title: string };
/** Strictly parse the live channel check response; anything else is not a confirmed target. */
export function parseChannel(v: unknown): Channel | null {
  const r = v as { mode?: unknown; channelId?: unknown; title?: unknown } | null;
  if (!r || r.mode !== 'live' || typeof r.channelId !== 'string' || !r.channelId.trim() || typeof r.title !== 'string' || !r.title.trim()) return null;
  return { channelId: r.channelId, title: r.title };
}
const origin = (): string => (typeof location === 'undefined' ? '' : location.origin);

const STATUS_EN: Record<RenderStatus['status'], string> = { queued: 'Queued', rendering: 'Rendering', ready: 'Done', failed: 'Failed' };
const STATUS_LABEL: Record<RenderStatus['status'], string> = {
  queued: '대기 중',
  rendering: '렌더링 중',
  ready: '완료',
  failed: '실패',
};

type Mount = { id: string; label: string; available?: boolean };
type DriveResult = { mount: { id: string; label: string }; folder: string; files: { name: string; path: string; bytes: number }[] };
/** Local copy into the Google Drive for desktop folder. Renders nothing when no Drive folder is mounted (or the route is missing). */
export function DriveCopy({ body, label = 'Drive에 복사' }: { body: { renderId: string } | { projectId: string }; label?: string }) {
  const [mounts, setMounts] = useState<Mount[]>([]), [mountId, setMountId] = useState<string>(), [busy, setBusy] = useState(false), [done, setDone] = useState<DriveResult | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    fetch('/api/editor/drive/status', { signal: ac.signal })
      .then(async (r) => (r.ok ? ((await r.json()) as { mounts?: Mount[] }) : null))
      .then((j) => { const list = (j?.mounts ?? []).filter((m) => m.available !== false); setMounts(list); if (list.length === 1) setMountId(list[0]!.id); })
      .catch(() => {});
    return () => ac.abort();
  }, []);
  const key = JSON.stringify(body);
  useEffect(() => { setDone(null); }, [key]);
  if (!mounts.length) return null;
  const mount = mounts.find((m) => m.id === mountId);
  const copy = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch('/api/editor/drive/copy', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ ...body, ...(mountId ? { mountId } : {}) }) });
      const j = (await r.json().catch(() => null)) as (DriveResult & { error?: { code?: string; message?: string }; mounts?: Mount[] }) | null;
      if (r.status === 409 && j?.error?.code === 'editor_drive_choose' && j.mounts?.length) { setMounts(j.mounts); setMountId(undefined); throw new Error('계정을 고르세요'); }
      if (!r.ok || !j?.files) throw new Error(j?.error?.message || `복사 실패 (${r.status})`);
      setDone(j);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="drive-copy">
      <div className="flex items-center gap-2">
        {mounts.length > 1 && <Select aria-label="Drive 계정" data-testid="drive-mount" className="max-w-44" placeholder="계정" value={mountId} onValueChange={setMountId} options={mounts.map((m) => ({ value: m.id, label: m.label }))} />}
        <Tip label={mount?.label ?? 'Drive 계정 선택'}>
          <span className="inline-flex">
            <Button data-testid="drive-copy-run" disabled={busy || !mountId} onClick={() => void copy()}>{busy ? <Loader2 className="animate-spin" /> : done ? <Check /> : <HardDriveUpload />}{label}</Button>
          </span>
        </Tip>
        {mounts.length === 1 && <span className="truncate text-xs text-fg-2" data-testid="drive-account">{mount?.label}</span>}
      </div>
      {done && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs text-fg-2" data-testid="drive-result" role="status">
          {done.files.map((f) => <li key={f.path} className="truncate" title={f.path}>{f.path}</li>)}
        </ul>
      )}
    </div>
  );
}

export type ExportDialogProps = {
  project: EditorProject;
  projectId?: string;
  onClose: () => void;
  /** Current target; when omitted the dialog reads `project.loudness`. `null` = off. */
  loudness?: LoudnessTarget | null;
  /** Sets `project.loudness` (null removes the field). Without it the select is read-only. */
  onLoudness?: (target: LoudnessTarget | null) => void;
  /** Playhead on the edited timeline (sequence ms): the frame the thumbnail is made from. Default 0. */
  timeMs?: number;
  /** GET /editor/renders/capabilities. Absent/null (older API) = no encoder or quality choice is offered or sent. */
  capabilities?: RenderCapabilities | null;
  /** Sets project.captionLang (null = original). Without it the burn-in language is read-only. */
  onCaptionLang?: (lang: CaptionLang | null) => void;
  /** Called once each time a render is started (history snapshot). */
  onRenderStart?: () => void;
};
export type Encoder = 'auto' | 'videotoolbox' | 'x264';
export type Quality = 'draft' | 'standard' | 'high';
/** Query string for POST /editor/renders; '' when everything is at its default (older servers never see it). */
export function renderQuery(encoder: Encoder, quality: Quality, caps: RenderCapabilities | null | undefined): string {
  if (!caps) return '';
  const e = encoder === 'videotoolbox' && !caps.videotoolbox ? 'auto' : encoder;
  const q = [e !== 'auto' ? `encoder=${e}` : '', quality !== 'standard' ? `quality=${quality}` : ''].filter(Boolean).join('&');
  return q ? `?${q}` : '';
}
export const LANG_NAME: Record<string, string> = { en: 'English', ko: '한국어', ja: '日本語', zh: '中文', es: 'Español', de: 'Deutsch', fr: 'Français', vi: 'Tiếng Việt', id: 'Bahasa Indonesia', pt: 'Português' };
type Candidate = { thumbnailId: string; imageUrl: string; timeMs: number; layout?: string };
const validCandidate = (c: unknown): c is Candidate => { const o = c as Candidate | null; return !!o && typeof o.thumbnailId === 'string' && typeof o.imageUrl === 'string' && o.imageUrl.startsWith('/api/editor/thumbnails/'); };
type ThumbSide = 'left' | 'right';
type ThumbStyle = 'clean' | 'bold' | 'box';
type Thumb = { id: string; imageUrl: string };
const THUMB_TITLE_MAX = 40;

export function ExportDialog({ project, projectId, onClose, loudness, onLoudness, timeMs, capabilities, onCaptionLang, onRenderStart }: ExportDialogProps) {
  const { t, locale } = useTheiaLocale();
  const consentId = useId();
  const thumbConsentId = useId();
  // Parents often pass an inline onClose; keep the latest in a ref so it never retriggers effects.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const key = storageKey(projectId);
  const source = useMemo(() => snapshotSource(project), [project]);
  const geo = outputGeometry(project);
  const target = loudness !== undefined ? loudness : projectLoudness(project);
  const otioUrl = interchangeUrl(projectId, 'otio');
  const edlUrl = interchangeUrl(projectId, 'edl');
  const [init] = useState(() => restore(readStored(store(), key), source, origin()));

  const [renderId, setRenderId] = useState<string | null>(init.renderId);
  const [renderSource, setRenderSource] = useState<string | null>(init.renderId ? source : null);
  const [render, setRender] = useState<RenderStatus | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [staleNote, setStaleNote] = useState(init.stale);

  const [pub, setPub] = useState<PublishMode | null>(null);
  const [pubError, setPubError] = useState<string | null>(null);
  const [title, setTitle] = useState(init.title ?? project.title);
  const [description, setDescription] = useState(init.description ?? '');
  const [confirmed, setConfirmed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(init.receipt);

  const total = durationOf(project);
  const thumbAt = total > 0 ? Math.max(0, Math.min(total - 1, Math.round(Number.isFinite(timeMs) ? timeMs! : 0))) : null;
  const [thumbTitle, setThumbTitle] = useState(() => [...project.title.replace(/\s+/g, ' ').trim()].slice(0, THUMB_TITLE_MAX).join(''));
  const [thumbSide, setThumbSide] = useState<ThumbSide>('left');
  const [thumbStyle, setThumbStyle] = useState<ThumbStyle>('clean');
  const [thumb, setThumb] = useState<Thumb | null>(null);
  const [thumbError, setThumbError] = useState<string | null>(null);
  const [thumbSending, setThumbSending] = useState(false);
  const [thumbSent, setThumbSent] = useState<string | null>(null);
  const thumbSendingRef = useRef(false);
  const [encoder, setEncoder] = useState<Encoder>('auto'), [quality, setQuality] = useState<Quality>('standard');
  const optionsRef = useRef('');
  optionsRef.current = renderQuery(encoder, quality, capabilities);
  const startRef = useRef(onRenderStart);
  startRef.current = onRenderStart;
  const langs = Object.keys(project.translations ?? {}).filter((l) => Object.keys(project.translations?.[l as CaptionLang] ?? {}).length > 0) as CaptionLang[];
  // Three candidates from different moments; picking one makes it THE thumbnail (download / upload); null = the playhead frame below.
  const [cands, setCands] = useState<Candidate[] | null | 'off'>(null), [candRun, setCandRun] = useState(0), [picked, setPicked] = useState<Candidate | null>(null);
  // The thumbnail chosen in the 썸네일 tab (stored on the saved project): offered first and used unless another is picked here.
  const [projectChoice, setProjectChoice] = useState<ThumbChoiceView | null>(null), [useChoice, setUseChoice] = useState(true);
  useEffect(() => {
    if (!projectId) { setProjectChoice(null); return; }
    const ac = new AbortController();
    fetch(choiceUrl(projectId), { signal: ac.signal }).then(async (r) => { if (r.ok) setProjectChoice(parseChoice(await r.json())); }).catch(() => {});
    return () => ac.abort();
  }, [projectId]);

  const startingRef = useRef(false);
  const uploadingRef = useRef(false);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const current = renderSource === source;
  const [channel, setChannel] = useState<Channel | null>(null);
  const [channelError, setChannelError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const channelEpoch = useRef(0);
  const [modeNote, setModeNote] = useState<string | null>(null);
  const verdict = receipt ? receiptVsMode(receipt, pub?.mode ?? null) : null;
  // Restored receipts stay hidden until the publish mode is known and agrees.
  const receiptVisible = !!receipt && (verdict === 'ok' || verdict === 'unknown');
  const receiptPending = !!receipt && verdict === 'pending';

  // Project changed after a render: invalidate output, consent and receipt.
  useEffect(() => {
    if (renderSource !== null && renderSource !== source) {
      setRenderId(null);
      setRenderSource(null);
      setRender(null);
      setRenderError(null);
      setReceipt(null);
      setConfirmed(false);
      setUploadError(null);
      setStaleNote(true);
    }
  }, [source, renderSource]);

  // Channel confirmation is bound to one render and one mode: any change requires an explicit re-check.
  useEffect(() => {
    channelEpoch.current++;
    setChannel(null);
    setChannelError(null);
    setConfirmed(false);
  }, [renderId, pub?.mode]);

  // A cached receipt of the other kind (live vs simulation) is invalid: require a new render.
  useEffect(() => {
    if (!receipt || !pub) return;
    if (receiptVsMode(receipt, pub.mode) !== 'mismatch') return;
    setModeNote(
      receipt.simulated
        ? t('저장된 영수증은 시뮬레이션 결과인데 현재 모드는 실제 업로드입니다. 이전 렌더와 영수증을 무효화했으니 다시 렌더링하세요.', 'The saved receipt is from a simulation but the current mode is a real upload. The previous render and receipt were invalidated; render again.')
        : t('저장된 영수증은 실제 업로드 결과인데 현재 모드는 시뮬레이션입니다. 이전 렌더와 영수증을 무효화했으니 다시 렌더링하세요.', 'The saved receipt is from a real upload but the current mode is simulation. The previous render and receipt were invalidated; render again.'),
    );
    setReceipt(null);
    setRenderId(null);
    setRenderSource(null);
    setRender(null);
    setConfirmed(false);
  }, [receipt, pub]);

  // Persist (never consent).
  useEffect(() => {
    const live = renderId !== null && renderSource === source;
    writeStored(store(), key, {
      source,
      origin: origin(),
      renderId: live ? renderId : undefined,
      receipt: live && receipt ? receipt : undefined,
      receiptRenderId: live && receipt ? renderId : undefined,
      title,
      description,
    });
  }, [key, source, renderId, renderSource, receipt, title, description]);

  // Thumbnail preview: the clean frame at the playhead, remade (debounced) whenever an input changes.
  useEffect(() => {
    const text = thumbTitle.trim();
    if (thumbAt === null || !text) { setThumb(null); setThumbError(null); return; }
    const ac = new AbortController();
    const timer = setTimeout(() => {
      fetch('/api/editor/thumbnails', { method: 'POST', headers: JSON_HEADERS, signal: ac.signal, body: `{"project":${source},${JSON.stringify({ timeMs: thumbAt, title: text, side: thumbSide, style: thumbStyle }).slice(1)}` })
        .then(async (r) => {
          if (!r.ok) throw new Error(await responseError(r));
          const j = (await r.json()) as Partial<Thumb>;
          if (typeof j.id !== 'string' || typeof j.imageUrl !== 'string' || !j.imageUrl.startsWith('/api/editor/thumbnails/')) throw new Error('썸네일 응답이 올바르지 않습니다');
          setThumb({ id: j.id, imageUrl: j.imageUrl });
          setThumbError(null);
        })
        .catch((e: unknown) => { if (!ac.signal.aborted) { setThumb(null); setThumbError(`${t('썸네일 실패', 'Thumbnail failed')}: ${e instanceof Error ? e.message : String(e)}`); } });
    }, 350);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [source, thumbAt, thumbTitle, thumbSide, thumbStyle]);

  const candTitle = thumbTitle.trim();
  useEffect(() => {
    if (thumbAt === null || !candTitle) { setCands(null); setPicked(null); return; }
    const ac = new AbortController();
    setCands(null);
    setPicked(null);
    const timer = setTimeout(() => {
      fetch('/api/editor/thumbnails/candidates', { method: 'POST', headers: JSON_HEADERS, signal: ac.signal, body: `{"project":${source},${JSON.stringify({ title: candTitle, count: 3 }).slice(1)}` })
        .then(async (r) => {
          if (r.status === 404 || r.status === 501) { setCands('off'); return; }
          if (!r.ok) throw new Error(await responseError(r));
          const j = (await r.json()) as { candidates?: unknown[] };
          setCands((j.candidates ?? []).filter(validCandidate).slice(0, 3));
        })
        .catch(() => { if (!ac.signal.aborted) setCands([]); });
    }, 600);
    return () => { clearTimeout(timer); ac.abort(); };
  }, [source, thumbAt === null, candTitle, candRun]);

  // Publish status.
  useEffect(() => {
    const ac = new AbortController();
    fetch('/api/editor/publish/status', { signal: ac.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(await responseError(r));
        setPub((await r.json()) as PublishMode);
      })
      .catch((e: unknown) => {
        if (!ac.signal.aborted) setPubError(e instanceof Error ? e.message : String(e));
      });
    return () => ac.abort();
  }, []);

  // Poll render (also resumes a stored job after reopen/refresh).
  useEffect(() => {
    if (!renderId) return;
    const ac = new AbortController();
    void pollRender({ id: renderId, signal: ac.signal, onUpdate: setRender, onError: (m) => setRenderError(m) });
    return () => ac.abort();
  }, [renderId]);

  const startRender = useCallback(async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setRenderError(null);
    setStaleNote(false);
    setModeNote(null);
    channelEpoch.current++;
    setChannel(null);
    setConfirmed(false);
    setUploadError(null);
    setReceipt(null);
    setRender(null);
    const s = sourceRef.current;
    try {
      startRef.current?.();
      const r = await fetch(`/api/editor/renders${optionsRef.current}`, { method: 'POST', headers: JSON_HEADERS, body: s });
      if (!r.ok) throw new Error(await responseError(r));
      const j = (await r.json()) as { id?: string };
      if (!j.id) throw new Error('렌더 ID가 응답에 없습니다');
      if (sourceRef.current !== s) {
        setRenderError(t('렌더 중 프로젝트가 변경되었습니다. 다시 렌더링하세요.', 'The project changed during the render. Render again.'));
        return;
      }
      setRenderSource(s);
      setRenderId(j.id);
    } catch (e) {
      setRenderError(`${t('렌더 시작 실패', 'Render start failed')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, []);

  const checkChannel = useCallback(async () => {
    if (checkingRef.current || pub?.mode !== 'live') return;
    checkingRef.current = true;
    const epoch = channelEpoch.current;
    setChecking(true);
    setChannel(null);
    setChannelError(null);
    setConfirmed(false);
    try {
      const r = await fetch('/api/editor/publish/channel', { method: 'POST', headers: { 'x-studio-client': 'web', 'x-editor-publish-mode': 'live' } });
      if (!r.ok) throw new Error(await responseError(r));
      const c = parseChannel(await r.json());
      if (!c) throw new Error('채널 확인 응답이 올바르지 않습니다');
      if (epoch === channelEpoch.current) setChannel(c);
    } catch (e) {
      if (epoch === channelEpoch.current) setChannelError(`${t('채널 확인 실패', 'Channel check failed')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, [pub?.mode]);

  const publish = useCallback(async () => {
    if (uploadingRef.current || !renderId || !confirmed || !pub || pub.mode === 'disabled') return;
    if (pub.mode === 'live' && !channel) return;
    uploadingRef.current = true;
    setUploading(true);
    setUploadError(null);
    try {
      const r = await fetch('/api/editor/publish', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'x-editor-publish-mode': pub.mode, ...(pub.mode === 'live' && channel ? { 'x-editor-channel-id': channel.channelId } : {}) },
        body: JSON.stringify({ renderId, title: title.trim(), description, confirmed: true }),
      });
      if (!r.ok) throw new Error(await responseError(r));
      const j: unknown = await r.json();
      if (!validReceipt(j)) throw new Error('응답이 비공개 업로드 영수증 형식이 아닙니다');
      if (j.simulated !== (pub.mode === 'simulation') || receiptVsMode(j, pub.mode) !== 'ok') {
        throw new Error('영수증이 현재 업로드 모드와 일치하지 않아 표시하지 않습니다 (실제/시뮬레이션 불일치 또는 잘못된 링크)');
      }
      setReceipt(j);
    } catch (e) {
      setUploadError(`${t('업로드 실패', 'Upload failed')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setConfirmed(false);
      if (pub.mode === 'live') setChannel(null); // never silently reuse a target after an upload attempt
      uploadingRef.current = false;
      setUploading(false);
    }
  }, [renderId, confirmed, pub, channel, title, description]);

  const uploaded = receiptVisible && receipt && verdict === 'ok' ? receipt : null;
  const manual = thumb;
  const fromChoice = !picked && useChoice && !!projectChoice;
  const chosen: Thumb | null = picked ? { id: picked.thumbnailId, imageUrl: picked.imageUrl } : fromChoice ? { id: projectChoice!.thumbnailId, imageUrl: projectChoice!.imageUrl } : manual;
  const sendThumb = useCallback(async () => {
    if (thumbSendingRef.current || !chosen || !uploaded || !confirmed || !pub || pub.mode === 'disabled') return;
    if (pub.mode === 'live' && !channel) return;
    thumbSendingRef.current = true;
    setThumbSending(true);
    setThumbError(null);
    try {
      const r = await fetch('/api/editor/publish/thumbnail', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'x-editor-publish-mode': pub.mode, ...(pub.mode === 'live' && channel ? { 'x-editor-channel-id': channel.channelId } : {}) },
        body: JSON.stringify({ videoId: uploaded.videoId, thumbnailId: chosen.id, confirmed: true }),
      });
      if (!r.ok) throw new Error(await responseError(r));
      const j = (await r.json()) as { videoId?: unknown; thumbnailId?: unknown; simulated?: unknown };
      if (j.videoId !== uploaded.videoId || j.thumbnailId !== chosen.id || j.simulated !== (pub.mode === 'simulation')) throw new Error('응답이 요청한 영상·썸네일과 일치하지 않습니다');
      setThumbSent(chosen.id);
      toast(j.simulated ? t('썸네일 시뮬레이션 완료', 'Thumbnail simulation done') : t('썸네일 올림', 'Thumbnail uploaded'));
    } catch (e) {
      setThumbError(`${t('썸네일 업로드 실패', 'Thumbnail upload failed')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setConfirmed(false);
      if (pub.mode === 'live') setChannel(null); // never silently reuse a target after a write attempt
      thumbSendingRef.current = false;
      setThumbSending(false);
    }
  }, [chosen?.id, uploaded, confirmed, pub, channel]);
  const canThumb = !!chosen && !!uploaded && !!pub && pub.mode !== 'disabled' && (pub.mode !== 'live' || !!channel) && confirmed && !thumbSending;

  const busy = starting || render?.status === 'queued' || render?.status === 'rendering';
  const ready = current && render?.status === 'ready' && render.videoUrl ? render : null;
  const liveOk = pub?.mode !== 'live' || !!channel;
  const canPublish =
    !!ready && !!pub && pub.mode !== 'disabled' && liveOk && confirmed && title.trim().length > 0 && !uploading && !receipt;
  const progress = Math.max(0, Math.min(100, render?.progress ?? 0));

  const lv = (v: LoudnessTarget | null) => loudnessToValue(v) || 'off';
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onCloseRef.current(); }}>
      <DialogContent title={t('내보내기', 'Export')} data-testid="export-dialog">
        <DialogBody className="p-0">
          <DialogSection aria-label={t('출력 사양', 'Output spec')}>
            <p className="m-0 text-xs text-fg-2" data-testid="export-spec">{geo.label} · {geo.width}×{geo.height} · 30 fps · {t('자막 번인 + SRT', 'burned-in captions + SRT')}</p>
          </DialogSection>

          <DialogSection name={t('렌더링', 'Render')} aria-label={t('렌더링', 'Render')}>
            {staleNote && <p className="m-0 text-xs text-warn" role="status">{t('편집본 변경됨 · 다시 렌더링', 'Edit changed · render again')}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" data-autofocus onClick={() => void startRender()} disabled={busy}>
                {busy && <Loader2 className="animate-spin" />}{render && current ? t('다시 렌더링', 'Render again') : t('렌더링 시작', 'Start render')}
              </Button>
              <Tip label={onLoudness ? t('음량 맞춤', 'Loudness') : t('음량 맞춤 (읽기 전용)', 'Loudness (read-only)')}>
                <span className="inline-flex">
                  <Select aria-label={t('음량 맞춤', 'Loudness')} data-testid="export-loudness" className="w-44" value={lv(target)} disabled={!onLoudness || busy}
                    options={LOUDNESS_OPTIONS.map((o) => ({ value: lv(o.value), label: o.value === null ? t('음량 맞춤 끔', 'Loudness off') : o.label }))}
                    onValueChange={(v) => onLoudness?.(loudnessFromValue(v === 'off' ? '' : v))} />
                </span>
              </Tip>
              {capabilities && (
                <>
                  <Segmented aria-label={t('인코더', 'Encoder')} data-testid="export-encoder" value={encoder} onValueChange={setEncoder} disabled={busy}
                    options={[{ value: 'auto', label: t('자동', 'Auto'), name: capabilities.videotoolbox ? t('가능하면 GPU', 'GPU when available') : t('정밀 인코더 사용', 'Uses the precise encoder') },
                      { value: 'videotoolbox', label: 'GPU', name: capabilities.videotoolbox ? t('하드웨어 인코딩 · 빠름', 'Hardware encoding · fast') : t('이 Mac에서 사용 불가', 'Not available on this Mac'), disabled: !capabilities.videotoolbox },
                      { value: 'x264', label: t('정밀', 'Precise'), name: t('x264 · 느리고 작음', 'x264 · slower, smaller') }]} />
                  <Segmented aria-label={t('화질', 'Quality')} data-testid="export-quality" value={quality} onValueChange={setQuality} disabled={busy}
                    options={[{ value: 'draft', label: t('초안', 'Draft'), name: t('확인용 · 가장 빠름', 'For checking · fastest') }, { value: 'standard', label: t('표준', 'Standard') }, { value: 'high', label: t('고화질', 'High'), name: t('최종본 · 큰 파일', 'Final · large file') }]} />
                </>
              )}
              {(langs.length > 0 || project.captionLang) && (
                <Tip label={t('번인 자막 언어', 'Burned-in caption language')}>
                  <span className="inline-flex">
                    <Select aria-label={t('번인 자막 언어', 'Burned-in caption language')} data-testid="export-caption-lang" className="w-32" value={project.captionLang ?? 'original'} disabled={!onCaptionLang || busy}
                      options={[{ value: 'original', label: t('원문', 'Original') }, ...[...new Set([...langs, ...(project.captionLang ? [project.captionLang] : [])])].map((l) => ({ value: l as string, label: LANG_NAME[l] ?? l }))]}
                      onValueChange={(v) => onCaptionLang?.(v === 'original' ? null : (v as CaptionLang))} />
                  </span>
                </Tip>
              )}
              {render && current && <span className={render.status === 'failed' ? 'text-xs text-danger' : 'text-xs text-fg-2'} role="status">{t(STATUS_LABEL[render.status], STATUS_EN[render.status])}</span>}
            </div>
            {render && current && (render.status === 'queued' || render.status === 'rendering') && (
              <div className="flex items-center gap-2 text-xs text-fg-2" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} aria-label={t('렌더 진행률', 'Render progress')}>
                <span className="h-0.5 flex-1 overflow-hidden rounded-full bg-raise-2"><i className="block h-full bg-foreground" style={{ width: `${progress}%` }} /></span>
                <span className="w-8 text-right">{Math.round(progress)}%</span>
              </div>
            )}
            {render && current && render.status === 'failed' && <p className="m-0 text-sm text-danger" role="alert">{t('렌더 실패', 'Render failed')}: {render.error ?? t('알 수 없는 오류', 'Unknown error')}</p>}
            {renderError && <p className="m-0 text-sm text-danger" role="alert">{renderError}</p>}
            {ready && (
              <>
                <video className={`xd-video a${geo.label.replace(':', 'x')}`} src={ready.videoUrl} controls preload="metadata" aria-label={t('내보낸 영상 미리보기', 'Exported video preview')} />
                <div className="flex flex-wrap items-start gap-2">
                  <Button asChild><a href={ready.videoUrl} download aria-label={t('MP4 다운로드', 'Download MP4')}><Download />MP4</a></Button>
                  {ready.srtUrl && <Button asChild><a href={ready.srtUrl} download aria-label={t('SRT 다운로드', 'Download SRT')}><Download />SRT</a></Button>}
                  {ready.srtUrl && renderId && langs.map((l) => (
                    <span key={l} className="inline-flex gap-px" data-testid={`export-captions-${l}`}>
                      <Button asChild className="rounded-r-none"><a href={`/api/editor/renders/${renderId}/captions?lang=${l}`} download={`captions.${l}.srt`} aria-label={`${LANG_NAME[l] ?? l} ${t(t('SRT 다운로드', 'Download SRT'), 'SRT download')}`}><Download />{l.toUpperCase()} SRT</a></Button>
                      <Button asChild className="rounded-l-none"><a href={`/api/editor/renders/${renderId}/captions?lang=${l}&format=vtt`} download={`captions.${l}.vtt`} aria-label={`${LANG_NAME[l] ?? l} ${t('VTT 다운로드', 'VTT download')}`}>VTT</a></Button>
                    </span>
                  ))}
                  {renderId && <DriveCopy body={{ renderId }} />}
                </div>
              </>
            )}
          </DialogSection>

          {otioUrl && edlUrl && projectId && (
            <DialogSection name={t('편집 목록', 'Edit list')} aria-label={t('편집 목록 내려받기', 'Download edit list')}>
              <div className="flex flex-wrap items-start gap-2">
                <Button asChild><a href={otioUrl} download aria-label={t('OTIO 다운로드', 'Download OTIO')}><Download />OTIO</a></Button>
                <Button asChild><a href={edlUrl} download aria-label={t('EDL 다운로드', 'Download EDL')}><Download />EDL</a></Button>
                {!ready && <DriveCopy body={{ projectId }} />}
              </div>
            </DialogSection>
          )}

          <DialogSection name={t('썸네일', 'Thumbnail')} aria-label={t('썸네일', 'Thumbnail')} data-testid="thumb-row">
            <div className="flex flex-wrap items-center gap-2">
              <Input aria-label={t('썸네일 문구', 'Thumbnail text')} placeholder={t('문구', 'Text')} className="min-w-40 flex-1" maxLength={THUMB_TITLE_MAX} value={thumbTitle} disabled={thumbAt === null} onChange={(e) => setThumbTitle(e.target.value)} />
              <Segmented aria-label={t('문구 위치', 'Text position')} value={thumbSide} onValueChange={setThumbSide} disabled={thumbAt === null}
                options={[{ value: 'left', icon: <PanelLeft />, name: t('왼쪽', 'Left') }, { value: 'right', icon: <PanelRight />, name: t('오른쪽', 'Right') }]} />
              <Segmented aria-label={t('썸네일 스타일', 'Thumbnail style')} value={thumbStyle} onValueChange={setThumbStyle} disabled={thumbAt === null}
                options={[{ value: 'clean', label: t('깔끔', 'Clean') }, { value: 'bold', label: t('굵게', 'Bold') }, { value: 'box', label: t('박스', 'Box') }]} />
            </div>
            {projectChoice && (
              <label className="flex items-center gap-2 text-sm text-fg-2" data-testid="thumb-project-choice">
                <Checkbox checked={fromChoice} onCheckedChange={(v) => { setUseChoice(v === true); if (v === true) setPicked(null); }} aria-label={t('정한 썸네일 쓰기', 'Use the chosen thumbnail')} />
                <img src={projectChoice.imageUrl} alt="" className="aspect-video w-16 rounded-sm object-cover" />
                <span>{t('썸네일 탭에서 정한 썸네일', 'Thumbnail chosen in the Thumbnails tab')}{projectChoice.text ? ` · ${projectChoice.text}` : ''}</span>
              </label>
            )}
            {thumbAt !== null && cands !== 'off' && !!candTitle && (
              <div className="flex items-stretch gap-1.5" role="radiogroup" aria-label={t('썸네일 후보', 'Thumbnail candidates')} data-testid="thumb-candidates" aria-busy={cands === null}>
                {cands === null ? [0, 1, 2].map((i) => <Skeleton key={i} className="aspect-video min-w-0 flex-1 rounded-md" data-testid="thumb-candidate-loading" />)
                  : cands.map((c, i) => (
                    <button key={c.thumbnailId} type="button" data-ui="thumb-candidate" role="radio" aria-checked={picked?.thumbnailId === c.thumbnailId} aria-label={t(`후보 ${i + 1}`, `Candidate ${i + 1}`)} data-testid="thumb-candidate"
                      className={cn('aspect-video min-w-0 flex-1 cursor-pointer overflow-hidden rounded-md border border-line bg-field p-0 outline-none hover:border-line-2 focus-visible:outline-1 focus-visible:outline-solid focus-visible:outline-ring aria-checked:border-foreground')}
                      onClick={() => setPicked(picked?.thumbnailId === c.thumbnailId ? null : c)}>
                      <img src={c.imageUrl} alt="" className="block size-full object-cover" draggable={false} />
                    </button>
                  ))}
                <IconButton label={t('후보 다시 만들기', 'Regenerate candidates')} data-testid="thumb-candidates-refresh" disabled={cands === null} onClick={() => setCandRun((n) => n + 1)}><RefreshCw /></IconButton>
              </div>
            )}
            {(thumbAt !== null || fromChoice) && (
              <div className="xd-thumb" data-testid="thumb-frame" data-source={picked ? 'candidate' : fromChoice ? 'chosen' : 'playhead'}>
                {chosen && <img src={chosen.imageUrl} alt={t('썸네일 미리보기', 'Thumbnail preview')} data-testid="thumb-preview" />}
              </div>
            )}
            {thumbError && <p className="m-0 text-sm text-danger" role="alert">{thumbError}</p>}
            <div className="flex flex-wrap items-center gap-2">
              {chosen && <Button asChild><a href={chosen.imageUrl} download="thumbnail.jpg" aria-label={t('썸네일 다운로드', 'Download thumbnail')}><Download />JPG</a></Button>}
              {uploaded && pub?.mode === 'live' && (
                <Button aria-label={channel ? t('업로드할 채널 다시 확인', 'Recheck upload channel') : t('업로드할 채널 확인', 'Check upload channel')} onClick={() => void checkChannel()} disabled={checking || thumbSending}>
                  {checking && <Loader2 className="animate-spin" />}{channel ? channel.title : t('채널 확인', 'Check channel')}
                </Button>
              )}
              {uploaded ? (
                <>
                  <span className="inline-flex items-center gap-1.5 text-sm text-fg-2">
                    <Checkbox id={thumbConsentId} checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} disabled={!chosen || !pub || pub.mode === 'disabled' || (pub.mode === 'live' && !channel) || thumbSending} />
                    <label data-ui="consent" htmlFor={thumbConsentId}>{t('동의', 'Agree')}</label>
                  </span>
                  <Button variant="secondary" data-testid="thumb-upload" onClick={() => void sendThumb()} disabled={!canThumb}>
                    {thumbSending ? <Loader2 className="animate-spin" /> : chosen && thumbSent === chosen.id ? <Check /> : <ImageUp />}{t('썸네일 올리기', 'Upload thumbnail')}
                  </Button>
                </>
              ) : (
                <Tip label={t('영상 업로드 후', 'After the video upload')}>
                  <span className="inline-flex"><Button variant="secondary" data-testid="thumb-upload" disabled><ImageUp />{t('썸네일 올리기', 'Upload thumbnail')}</Button></span>
                </Tip>
              )}
            </div>
          </DialogSection>

          <DialogSection name={t('YouTube 비공개 업로드', 'YouTube private upload')} aria-label={t('비공개 업로드', 'Private upload')}>
            {pubError && <p className="m-0 text-sm text-danger" role="alert">{t('업로드 상태 확인 실패', 'Upload status check failed')}: {pubError}</p>}
            {pub && (
              <p className="m-0 text-xs text-fg-2" role="status">
                <b className="mr-1 font-semibold text-foreground">{pub.mode === 'live' ? t('실제 업로드', 'Real upload') : pub.mode === 'simulation' ? t('시뮬레이션', 'Simulation') : t('비활성', 'Disabled')}</b> {pub.message}
              </p>
            )}
            {modeNote && <p className="m-0 text-xs text-warn" role="status">{modeNote}</p>}
            {receiptPending ? (
              <p className="m-0 text-xs text-fg-2" role="status">{t('업로드 기록 확인 중', 'Checking upload record')}</p>
            ) : receiptVisible && receipt ? (
              <div className="flex flex-col gap-1 text-sm" role="status">
                <b>{receipt.simulated ? t('시뮬레이션 완료 (실제 업로드 아님)', 'Simulation done (not a real upload)') : t('비공개 업로드 완료 기록', 'Private upload record')}</b>
                <span className="text-fg-2">{t('영상 ID', 'Video ID')}: <code>{receipt.videoId}</code></span>
                {!receipt.simulated && receipt.url && <a className="text-foreground" href={receipt.url} target="_blank" rel="noreferrer noopener">{t('YouTube에서 현재 상태 보기', 'View current state on YouTube')}</a>}
              </div>
            ) : (
              <>
                <Field label={t('제목', 'Title')}>
                  <Input value={title} maxLength={100} onChange={(e) => { setTitle(e.target.value); setConfirmed(false); }} disabled={!ready || uploading} />
                </Field>
                <Field label={t('설명', 'Description')}>
                  <Textarea rows={3} maxLength={5000} value={description} onChange={(e) => { setDescription(e.target.value); setConfirmed(false); }} disabled={!ready || uploading} />
                </Field>
                {pub?.mode === 'live' && (
                  <div className="flex flex-col gap-1.5">
                    <div><Button aria-label={channel ? t('업로드할 채널 다시 확인', 'Recheck upload channel') : t('업로드할 채널 확인', 'Check upload channel')} onClick={() => void checkChannel()} disabled={!ready || checking || uploading}>
                      {checking && <Loader2 className="animate-spin" />}{channel ? t('채널 다시 확인', 'Recheck channel') : t('채널 확인', 'Check channel')}
                    </Button></div>
                    {channel && <p className="m-0 text-sm text-fg-2" role="status">{t('업로드 대상', 'Upload target')}: <b className="text-foreground">{channel.title}</b> <code>{channel.channelId}</code></p>}
                    {channelError && <p className="m-0 text-sm text-danger" role="alert">{channelError}</p>}
                  </div>
                )}
                <div className="flex items-start gap-2 text-sm text-fg-2">
                  <Checkbox id={consentId} className="mt-0.5" checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} disabled={!ready || !pub || pub.mode === 'disabled' || !liveOk || uploading} />
                  <label data-ui="consent" htmlFor={consentId}>{locale === 'en' ? <>I agree to upload this video as <b className="text-foreground">private</b> {pub?.mode === 'live' && channel ? <>to channel <b className="text-foreground">{channel.title}</b> ({channel.channelId})</> : 'to my YouTube channel'}.</> : <>이 영상을 <b className="text-foreground">비공개</b>로 {pub?.mode === 'live' && channel ? <>채널 <b className="text-foreground">{channel.title}</b>({channel.channelId})에</> : '내 YouTube 채널에'} 업로드하는 것에 동의합니다.</>}</label>
                </div>
                <div><Button variant="secondary" className="xd-upload" onClick={() => void publish()} disabled={!canPublish}>
                  {uploading && <Loader2 className="animate-spin" />}{t('비공개로 업로드', 'Upload as private')}
                </Button></div>
                {uploadError && <p className="m-0 text-sm text-danger" role="alert">{uploadError}</p>}
              </>
            )}
          </DialogSection>
          {uploaded && current && renderId && pub && pub.mode!=='disabled' && <PublicVisibility key={`${renderId}:${uploaded.videoId}:${pub.mode}`} renderId={renderId} videoId={uploaded.videoId} mode={pub.mode}/>}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

export default ExportDialog;
