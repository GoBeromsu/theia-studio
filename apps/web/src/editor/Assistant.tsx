import { useState, type ReactNode } from 'react';
import { ArrowUp, AudioLines, ScissorsLineDashed, SlidersHorizontal, Speech } from 'lucide-react';
import { durationOf, type EditorProject } from '../../../../contracts/editor.ts';
import { shortTime } from './model.ts';
import './dock.css';
import { ChangeList, ErrorRow, graphicCount, TimelineGraphic, timelineLabel, type ChangeGroup } from './DirectorPanel.tsx';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Input } from './ui/index.ts';
export type AssistKind = 'silence' | 'captions' | 'command';
export type Proposal = {
  project: EditorProject;
  summary: string;
  details: string[];
  engine: string;
  base: EditorProject;
  /** 'director' = cloud subscription director; absent = local planner. */
  source?: 'director';
  /** Korean label of the specialist that produced it ("컷"); absent for the whole-edit director and local tools. */
  role?: string;
  /** Crew: change lines per agent (colour dot, failed agents with their hint). */
  groups?: ChangeGroup[];
};
type Props = {
  project: EditorProject;
  selected: string | null;
  busy: string;
  error: string;
  proposal: Proposal | null;
  preview: boolean;
  onPreview: (v: boolean) => void;
  onRun: (kind: AssistKind, command: string, language: 'ko' | 'en', selectedOnly: boolean) => void;
  onApply: () => void;
  onDiscard: () => void;
  /** Save the proposal as a new project instead of changing the current one. */
  onSaveCopy?: () => void;
  /** Crew / director panel, kept mounted (hidden while a proposal is reviewed) so a job is not lost. */
  director?: ReactNode;
  /** Director job running: local tools wait so two proposals never race. */
  directorBusy?: boolean;
};
export function Assistant({ project, selected, busy, error, proposal, preview, onPreview, onRun, onApply, onDiscard, onSaveCopy, director, directorBusy = false }: Props) {
  const [command, setCommand] = useState(''),
    [lang, setLang] = useState<'ko' | 'en'>('en'),
    [scope, setScope] = useState(false);
  const locked = !!busy || directorBusy || project.clips.length === 0,
    onClip = scope && !!selected,
    run = (kind: AssistKind, text = command) => onRun(kind, text, lang, onClip);
  return (
    <aside className="ed-assistant" aria-label="편집 에이전트">
      <div className="ed-agent-scroll">
        {director && <div hidden={!!proposal}>{director}</div>}
        {proposal && (
          <div className="flex min-w-0 flex-col gap-2 p-2.5" aria-live="polite" data-testid="proposal">
            <div className="flex min-w-0 flex-col gap-0.5">
              {proposal.role && (
                <span className="text-xs text-fg-2" data-testid="proposal-role">
                  {proposal.role} 담당의 편집안
                </span>
              )}
              <b className="text-base font-semibold text-fg" data-testid="proposal-summary">{proposal.summary}</b>
            </div>
            <div className="flex min-w-0 flex-wrap gap-x-2.5 gap-y-0.5 text-xs text-fg-2">
              <span>
                {shortTime(durationOf(project))} → <b className="font-medium text-fg">{shortTime(durationOf(proposal.project))}</b>
              </span>
              <span>클립 {proposal.project.clips.length}</span>
              <span>자막 {proposal.project.captions.length}</span>
              <span data-testid="proposal-graphics" aria-label={`그래픽 ${graphicCount(project)}개에서 ${graphicCount(proposal.project)}개로`}>
                그래픽 {graphicCount(project)} → {graphicCount(proposal.project)}
              </span>
            </div>
            <TimelineGraphic project={proposal.project} label={timelineLabel(proposal.project)} />
            <ChangeList details={proposal.details} groups={proposal.groups} />
            <div className="flex rounded-md bg-field p-0.5" role="group" aria-label="원본과 제안 비교">
              <Button variant="ghost" className="h-5.5 flex-1" data-testid="proposal-before" aria-pressed={!preview} onClick={() => onPreview(false)}>
                현재
              </Button>
              <Button variant="ghost" className="h-5.5 flex-1" data-testid="proposal-preview" aria-pressed={preview} onClick={() => onPreview(true)}>
                제안
              </Button>
            </div>
            <div className="flex min-w-0 gap-1">
              <Button variant="primary" className="flex-1" data-testid="proposal-apply" aria-label="제안 적용" onClick={onApply}>
                적용
              </Button>
              {onSaveCopy && (
                <Button data-testid="director-apply-copy" aria-label="새 프로젝트로 저장" onClick={onSaveCopy}>
                  복사본
                </Button>
              )}
              <Button variant="ghost" data-testid={proposal.source === 'director' ? 'director-reject' : 'proposal-discard'} onClick={onDiscard}>
                취소
              </Button>
            </div>
          </div>
        )}
        {busy && (
          <p role="status" className="m-0 truncate px-2.5 pb-2 text-xs text-fg-2">
            {busy}
          </p>
        )}
        {error && (
          <div className="px-2.5 pb-2">
            <ErrorRow message={error} testid="assistant-error" />
          </div>
        )}
      </div>
      <form
        className="flex shrink-0 flex-col gap-1.5 border-t border-line p-2.5"
        hidden={!!proposal}
        onSubmit={(e) => {
          e.preventDefault();
          if (command.trim() && !locked && !proposal) run('command');
        }}
      >
        <div className="flex items-center gap-0.5" role="group" aria-label="빠른 편집" data-testid="quick-tools">
          <IconButton label="무음 줄이기" tipSide="top" data-testid="quick-silence" disabled={locked} onClick={() => run('silence')}>
            <AudioLines />
          </IconButton>
          <IconButton label="자동 자막" tipSide="top" data-testid="quick-captions" disabled={locked} onClick={() => run('captions')}>
            <Speech />
          </IconButton>
          <IconButton label="오프닝 다듬기" tipSide="top" data-testid="quick-opening" disabled={locked} onClick={() => { setCommand('앞 2초 잘라줘'); run('command', '앞 2초 잘라줘'); }}>
            <ScissorsLineDashed />
          </IconButton>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton label="대상 · 음성 언어" tipSide="top" data-testid="quick-options" className="ml-auto">
                <SlidersHorizontal />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuLabel>대상</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={onClip ? 'clip' : 'sequence'} onValueChange={(v) => setScope(v === 'clip')}>
                <DropdownMenuRadioItem value="sequence">전체 시퀀스</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="clip" disabled={!selected}>선택 클립</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>음성</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={lang} onValueChange={(v) => setLang(v as 'ko' | 'en')}>
                <DropdownMenuRadioItem value="en">English</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="ko">한국어</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="flex min-w-0 gap-1">
          <Input data-testid="assistant-command" aria-label="편집 명령" value={command} maxLength={500} placeholder="편집 명령" onChange={(e) => setCommand(e.target.value)} />
          <IconButton type="submit" variant="secondary" label="제안 받기" keys="Enter" tipSide="top" data-testid="run-command" disabled={locked || !command.trim() || !!proposal}>
            <ArrowUp />
          </IconButton>
        </div>
      </form>
    </aside>
  );
}
