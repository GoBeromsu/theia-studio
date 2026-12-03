import { Captions, Copy, Film, FolderPlus, Magnet, MousePointer2, Music, Plus, Redo2, Scissors, Trash2, Undo2, Upload } from 'lucide-react';
import { useState } from 'react';
import {
  Button, Checkbox, Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, ContextMenu, ContextMenuContent, ContextMenuItem,
  ContextMenuSeparator, ContextMenuTrigger, Dialog, DialogContent, DialogFooter, DialogClose, DialogSection, DialogTrigger, DropdownMenu,
  DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, Field, IconButton, Input, Kbd,
  Popover, PopoverContent, PopoverTrigger, ScrollArea, Segmented, Select, Separator, Skeleton, Slider, Switch, Tabs, TabsContent, TabsList, TabsTrigger, Textarea, Tip, cn, toast,
} from '../index.ts';

export type DemoOpen = 'dialog' | 'menu' | 'select' | 'popover' | 'palette' | 'toast' | undefined;
const row = 'flex flex-wrap items-center gap-2';
const cell = 'flex flex-col gap-2 border-b border-line px-3.5 py-3';
const name = 'text-xs leading-none text-fg-2';

/** Every kit component on one page, with real state. Not routed: rendered by ui/kit.test.tsx and by demo/index.html for the screenshot script. */
export function KitDemo({ open }: { open?: DemoOpen }) {
  const [tool, setTool] = useState<'select' | 'blade'>('select');
  const [role, setRole] = useState('cut');
  const [lufs, setLufs] = useState<string | undefined>('off');
  const [gain, setGain] = useState(-6.5);
  const [committed, setCommitted] = useState(-6.5);
  const [snap, setSnap] = useState(true);
  const [share, setShare] = useState(false);
  const [work, setWork] = useState(true);
  const [palette, setPalette] = useState(open === 'palette');
  return (
    <div data-testid="kit-demo" className="grid min-h-0 flex-1 grid-cols-2 content-start overflow-auto bg-panel">
      <section className={cell}>
        <span className={name}>Button</span>
        <div className={row}>
          <Button variant="primary">내보내기</Button>
          <Button><Upload />가져오기</Button>
          <Button variant="ghost">취소</Button>
          <Button variant="danger">삭제</Button>
          <Button disabled>리플 삭제</Button>
        </div>
      </section>
      <section className={cell}>
        <span className={name}>IconButton · Tip · Separator</span>
        <div className={row} role="toolbar" aria-label="편집">
          <IconButton label="실행 취소" action="edit.undo"><Undo2 /></IconButton>
          <IconButton label="다시 실행" action="edit.redo" disabled><Redo2 /></IconButton>
          <Separator orientation="vertical" />
          <IconButton label="분할" action="edit.split" data-testid="demo-split"><Scissors /></IconButton>
          <IconButton label="스냅" action="snap.toggle" pressed={snap} onClick={() => setSnap((v) => !v)}><Magnet /></IconButton>
          <IconButton label="삭제" action="edit.delete" variant="danger"><Trash2 /></IconButton>
          <Separator orientation="vertical" />
          <Tip label="자막 추가" action="caption.add"><Button variant="ghost"><Captions />자막</Button></Tip>
          <Kbd>⌘K</Kbd>
        </div>
      </section>
      <section className={cell}>
        <span className={name}>Segmented</span>
        <div className={row}>
          <Segmented
            aria-label="도구"
            value={tool}
            onValueChange={setTool}
            options={[
              { value: 'select', icon: <MousePointer2 />, name: '선택 도구', action: 'tool.select' },
              { value: 'blade', icon: <Scissors />, name: '블레이드 도구', action: 'tool.blade' },
            ]}
          />
          <Segmented
            aria-label="에이전트"
            value={role}
            onValueChange={setRole}
            options={[{ value: 'cut', label: '컷' }, { value: 'audio', label: '음성' }, { value: 'caption', label: '자막' }, { value: 'motion', label: '모션' }, { value: 'all', label: '전체', disabled: true }]}
          />
        </div>
      </section>
      <section className={cn(cell, 'p-0')}>
        <Tabs defaultValue="media" className="flex flex-col">
          <TabsList>
            <TabsTrigger value="media">미디어</TabsTrigger>
            <TabsTrigger value="captions">자막</TabsTrigger>
            <TabsTrigger value="clip">클립</TabsTrigger>
          </TabsList>
          <TabsContent value="media">
            <EmptyState icon={<Film />} title="미디어 없음" action={<Button><Upload />가져오기</Button>} />
          </TabsContent>
          <TabsContent value="captions"><EmptyState icon={<Captions />} title="자막 없음" /></TabsContent>
          <TabsContent value="clip"><EmptyState title="클립을 선택하세요" /></TabsContent>
        </Tabs>
      </section>
      <section className={cell}>
        <span className={name}>Field · Input · Textarea · Select</span>
        <div className="grid grid-cols-2 gap-2">
          <Field label="제목"><Input defaultValue="해안선의 기록" /></Field>
          <Field label="음량 맞춤">
            <Select
              aria-label="음량 맞춤"
              data-testid="demo-lufs"
              value={lufs}
              onValueChange={setLufs}
              defaultOpen={open === 'select'}
              options={[{ value: 'off', label: '끔' }, { value: '-14', label: '−14 LUFS · YouTube' }, { value: '-16', label: '−16 LUFS' }, { value: '-23', label: '−23 LUFS' }]}
            />
          </Field>
          <Field label="요청" className="col-span-2"><Textarea placeholder="요청" rows={2} /></Field>
          <Field label="모델"><Input placeholder="모델 ID" aria-invalid="true" defaultValue="" /></Field>
          <Field label="검색"><Input placeholder="검색" disabled /></Field>
        </div>
      </section>
      <section className={cell}>
        <span className={name}>Slider · Switch · Checkbox</span>
        <Field label="볼륨" hint={<span data-testid="demo-gain">{`${gain.toFixed(1)} dB`}</span>}>
          <Slider aria-label="볼륨" min={-60} max={12} step={0.5} value={gain} onValueChange={setGain} onValueCommit={setCommitted} resetTo={0} />
        </Field>
        <span className="text-xs text-fg-2" data-testid="demo-committed">{committed.toFixed(1)}</span>
        <div className={row}>
          <label className="flex items-center gap-2 text-sm"><Switch checked={work} onCheckedChange={setWork} aria-label="작업 모습 보기" />작업 모습 보기</label>
          <label className="flex items-center gap-2 text-sm"><Checkbox checked={share} onCheckedChange={(v) => setShare(v === true)} />자막 글자 공유</label>
          <Checkbox checked="indeterminate" aria-label="일부 선택" />
          <Switch disabled aria-label="사용 안 함" />
        </div>
      </section>
      <section className={cell}>
        <span className={name}>Dialog · Popover · DropdownMenu · ContextMenu · Command · Toast</span>
        <div className={row}>
          <Dialog defaultOpen={open === 'dialog'}>
            <DialogTrigger asChild><Button>설정</Button></DialogTrigger>
            <DialogContent title="설정" size="sm" data-testid="demo-dialog">
              <DialogSection name="화면">
                <Segmented aria-label="테마" value="dark" onValueChange={() => {}} options={[{ value: 'dark', label: '다크' }, { value: 'grey', label: '그레이' }]} />
              </DialogSection>
              <DialogSection name="에이전트">
                <Field label="모델"><Input defaultValue="" placeholder="모델 ID" /></Field>
              </DialogSection>
              <DialogFooter>
                <DialogClose asChild><Button variant="ghost">취소</Button></DialogClose>
                <Button variant="primary">저장</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Popover defaultOpen={open === 'popover'}>
            <PopoverTrigger asChild><Button>모델</Button></PopoverTrigger>
            <PopoverContent>
              <Field label="모델"><Input defaultValue="" placeholder="모델 ID" /></Field>
            </PopoverContent>
          </Popover>
          <DropdownMenu defaultOpen={open === 'menu'}>
            <DropdownMenuTrigger asChild><Button><Plus />추가</Button></DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuLabel>미디어</DropdownMenuLabel>
              <DropdownMenuItem icon={<Upload />} action="app.import">가져오기</DropdownMenuItem>
              <DropdownMenuItem icon={<FolderPlus />}>새 폴더</DropdownMenuItem>
              <DropdownMenuItem icon={<Music />} disabled>음악으로 추가</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem checked={snap} onCheckedChange={setSnap} action="snap.toggle">스냅</DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem icon={<Trash2 />} danger action="edit.delete">삭제</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div data-testid="demo-clip" className="flex h-(--h-ctl) items-center rounded-sm bg-video-bg px-2 text-xs text-fg">클립 (우클릭)</div>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem icon={<Scissors />} action="edit.split">분할</ContextMenuItem>
              <ContextMenuItem icon={<Copy />} action="clip.duplicate">복제</ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem icon={<Trash2 />} danger action="edit.ripple">리플 삭제</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          <Button onClick={() => setPalette(true)}>팔레트</Button>
          <CommandDialog open={palette} onOpenChange={setPalette} label="명령 팔레트">
            <CommandInput placeholder="명령 검색" />
            <CommandList>
              <CommandEmpty>결과 없음</CommandEmpty>
              <CommandGroup heading="편집">
                <CommandItem icon={<Scissors />} action="edit.split" onSelect={() => setPalette(false)}>재생 헤드에서 분할</CommandItem>
                <CommandItem icon={<Captions />} action="caption.add" onSelect={() => setPalette(false)}>자막 추가</CommandItem>
              </CommandGroup>
              <CommandGroup heading="프로젝트">
                <CommandItem icon={<Upload />} action="app.export" onSelect={() => setPalette(false)}>내보내기</CommandItem>
              </CommandGroup>
            </CommandList>
          </CommandDialog>
          <Button data-testid="demo-toast" onClick={() => toast('외부 편집을 불러왔습니다', { action: { label: '실행 취소', run: () => {} } })}>토스트</Button>
          <Button variant="ghost" onClick={() => toast.error('저장하지 못했습니다')}>오류</Button>
        </div>
      </section>
      <section className={cell}>
        <span className={name}>ScrollArea · Skeleton · Command</span>
        <div className="grid grid-cols-2 gap-2">
          <ScrollArea className="h-24 rounded-md border border-line">
            <ul className="m-0 list-none p-1">
              {Array.from({ length: 12 }, (_, i) => <li key={i} className="flex h-(--h-ctl) items-center rounded-sm px-2 hover:bg-raise">{`coastline-${String(i + 1).padStart(2, '0')}.mp4`}</li>)}
            </ul>
          </ScrollArea>
          <div className="flex flex-col gap-2">
            <Skeleton className="aspect-video w-24" />
            <Skeleton className="h-3 w-32" />
            <Command className="rounded-md border border-line" label="명령">
              <CommandInput placeholder="명령 검색" />
            </Command>
          </div>
        </div>
      </section>
    </div>
  );
}
