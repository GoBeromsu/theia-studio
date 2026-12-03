import { Check, Download, FileJson, ScanSearch } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogSection, Segmented, Textarea, Tip } from './ui/index.ts';

export type VisualReviewFocus = 'markers' | 'grade' | 'framing';
export interface VisualReviewPacket { token: string; clip: string; sample: { filename: string; max_ms: number }; window: { duration_ms: number } }
export interface VisualReviewDiffView {
  markers: { atMs: number; sequenceMs: number; label: string }[];
  grade?: { before: Record<string, number>; after: Record<string, number> };
  framing?: { before: { zoom: number; x: number; y: number } | null; after: { zoom: number; x: number; y: number } };
  lines: string[];
}
export interface VisualReviewPreviewView { token: string; resultSha256: string; draftTitle: string; note: string | null; diff: VisualReviewDiffView }
export interface VisualReviewApi {
  request(input: { projectId: string; clipId: string; revision: number; focus: VisualReviewFocus; windowStartMs?: number }): Promise<{ request: VisualReviewPacket; filename: string; json: string }>;
  sample(token: string): Promise<{ blob: Blob; filename: string }>;
  preview(reply: string): Promise<VisualReviewPreviewView>;
  confirm(token: string, resultSha256: string): Promise<{ draftId: string; title: string }>;
}
export interface VisualReviewDialogProps {
  open: boolean; onOpenChange: (open: boolean) => void;
  projectId: string; clipId: string; revision: number;
  /** Shown in the title area only; never sent. */
  clipLabel?: string; windowStartMs?: number;
  /** Called with the NEW draft id after an explicit save. */
  onSaved?: (draftId: string) => void;
  api?: VisualReviewApi;
  /** Browser file save; replaced in tests. */
  save?: (blob: Blob, filename: string) => void;
}
const HEADERS = { 'content-type': 'application/json', 'x-studio-client': 'web' };
async function post(path: string, body: unknown): Promise<Response> {
  const r = await fetch(`/api/editor/visual-review/${path}`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
  if (!r.ok) { const j = await r.json().catch(() => null) as { message?: string } | null; throw new Error(j?.message || `요청을 처리하지 못했습니다 (${r.status})`); }
  return r;
}
export const defaultVisualReviewApi: VisualReviewApi = {
  request: async (i) => (await post('request', { project_id: i.projectId, clip_id: i.clipId, revision: i.revision, focus: i.focus, ...(i.windowStartMs ? { window_start_ms: i.windowStartMs } : {}) })).json(),
  sample: async (token) => {
    const r = await post('sample', { token });
    return { blob: await r.blob(), filename: /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? 'visual-review.mp4' };
  },
  preview: async (reply) => (await post('preview', { reply })).json(),
  confirm: async (token, sha) => (await post('confirm', { token, result_sha256: sha, confirm: true })).json(),
};
function browserSave(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener'; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
const FOCUS = [{ value: 'markers', label: '마커' }, { value: 'grade', label: '색 보정' }, { value: 'framing', label: '구도' }] as const;
const fields = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(' · ') || '없음';
const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;

/** Manual hand-off: save the request and a small silent sample, attach them yourself in the app you use, paste the reply back.
 * Nothing is sent from here. Needs a UIProvider ancestor. */
export function VisualReviewDialog({ open, onOpenChange, projectId, clipId, revision, clipLabel, windowStartMs, onSaved, api = defaultVisualReviewApi, save = browserSave }: VisualReviewDialogProps) {
  const [focus, setFocus] = useState<VisualReviewFocus>('markers');
  const [made, setMade] = useState<{ request: VisualReviewPacket; filename: string; json: string } | null>(null);
  const packet = made?.request ?? null;
  const [reply, setReply] = useState('');
  const [view, setView] = useState<VisualReviewPreviewView | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (!open) { setMade(null); setReply(''); setView(null); setSaved(null); setError(null); } }, [open]);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : '처리하지 못했습니다.'); } finally { if (alive.current) setBusy(false); }
  };
  const pick = (v: VisualReviewFocus) => { setFocus(v); setMade(null); setView(null); setSaved(null); setError(null); };
  /** One request per focus; the JSON and the sample always come from the same token. */
  const ensure = async () => { if (made) return made; const r = await api.request({ projectId, clipId, revision, focus, windowStartMs }); setMade(r); return r; };
  const exportJson = () => run(async () => { const r = await ensure(); save(new Blob([r.json], { type: 'application/json' }), r.filename); });
  const exportSample = () => run(async () => { const r = await ensure(); const s = await api.sample(r.request.token); save(s.blob, s.filename); });
  const check = () => run(async () => { const v = await api.preview(reply); setView(v); setSaved(null); });
  const confirm = () => run(async () => { if (!view) return; const r = await api.confirm(view.token, view.resultSha256); setSaved(r.draftId); onSaved?.(r.draftId); });
  const d = view?.diff;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={clipLabel ? `시각 검토 · ${clipLabel}` : '시각 검토'} size="lg">
        <DialogBody className="p-0">
          <DialogSection name="종류">
            <Tip label="받을 제안의 종류"><span className="inline-flex"><Segmented aria-label="검토 종류" value={focus} onValueChange={pick} options={FOCUS} /></span></Tip>
          </DialogSection>
          <DialogSection name="내보내기">
            <div className="flex flex-wrap gap-2">
              <Tip label="요청 JSON을 파일로 저장"><Button onClick={exportJson} disabled={busy}><FileJson />요청 저장</Button></Tip>
              <Tip label="8초 이하 무음 샘플을 파일로 저장"><Button onClick={exportSample} disabled={busy}><Download />샘플 저장</Button></Tip>
            </div>
            {packet ? <span className="text-xs text-fg-2" data-testid="vr-ready">{packet.clip} · {packet.sample.filename} · {(packet.window.duration_ms / 1000).toFixed(1)}초</span> : null}
          </DialogSection>
          <DialogSection name="답변">
            <Tip label="받은 답변을 그대로 붙여넣기"><Textarea aria-label="답변 붙여넣기" rows={6} value={reply} onChange={(e) => { setReply(e.target.value); setView(null); setSaved(null); }} className="font-mono text-xs" placeholder="JSON" /></Tip>
            <div><Tip label="변경 내용을 미리 보기"><Button onClick={check} disabled={busy || !reply.trim()}><ScanSearch />검토</Button></Tip></div>
          </DialogSection>
          {view && d ? (
            <DialogSection name="변경 미리보기">
              {view.note ? <span className="text-xs text-fg-2">{view.note}</span> : null}
              <ul className="grid gap-1 text-sm" aria-label="변경 내용">
                {d.markers.map((m) => <li key={`${m.atMs}-${m.label}`}>마커 {clock(m.sequenceMs)} · {m.label}</li>)}
                {d.grade ? <li>색 보정 <del className="text-fg-2">{fields(d.grade.before)}</del> → <ins className="no-underline">{fields(d.grade.after)}</ins></li> : null}
                {d.framing ? <li>구도 <del className="text-fg-2">{d.framing.before ? fields(d.framing.before) : '원본'}</del> → <ins className="no-underline">{fields(d.framing.after)}</ins></li> : null}
              </ul>
              <span className="text-xs text-fg-2">새 초안 · {view.draftTitle}</span>
            </DialogSection>
          ) : null}
          {error ? <div role="alert" className="px-3.5 py-2 text-xs text-destructive">{error}</div> : null}
          {saved ? <div role="status" className="px-3.5 py-2 text-xs text-fg-2">새 초안으로 저장했습니다 · {saved}</div> : null}
        </DialogBody>
        <DialogFooter>
          <Tip label="원본은 두고 새 초안으로 저장"><Button variant="primary" onClick={confirm} disabled={busy || !view || !!saved}><Check />새 초안으로 저장</Button></Tip>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
