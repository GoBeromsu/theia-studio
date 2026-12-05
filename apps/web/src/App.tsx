// Web shell (WS6a): navigation, the SSE connection and the routes from the frozen C13 extension point. Screens
// attach only by adding apps/web/features/<name>/index.tsx. There is no login screen (principle 5).
// Layout follows a Linear-style shell: a fixed left sidebar with grouped nav, a slim top bar, and the page below.
import { lazy, Suspense, useState } from "react";
import {
  ArrowLeft, AudioLines, Captions, ChartNoAxesCombined, CheckCheck, CircleAlert, Clapperboard,
  ClipboardCheck, FileText, Layers, LayoutGrid, PanelLeft, Plus, Scissors, Settings2, type LucideIcon,
} from "lucide-react";
import { Navigate, NavLink, Route, Routes, useLocation } from "react-router";
import type { VideoList } from "@studio/contracts";
import { BlockerNotifier } from "../features/blockers/notify.tsx";
import { SseProvider, useSseStatus } from "./lib/sse.tsx";
import { featureRoutes } from "./routes.tsx";
import { useApi } from "./lib/useApi.ts";

const NAV_LABEL: Record<string, string> = {
  board: "보드",
  order: "주문",
  draft: "초안 확정",
  approval: "승인",
  confirm: "확인",
  blockers: "문제 결정",
  settings: "설정",
  insight: "메타 레이어",
  "captions-picker": "자막",
  "motion-picker": "모션",
  "cut-timeline": "편집",
  audio: "오디오",
  evidence: "근거",
};

// Sidebar groups follow the owner's flow; feature folders not listed here land, sorted by name, in the group before the unnamed bottom group.
const NAV_GROUPS: { title: string; names: string[] }[] = [
  { title: "", names: ["order"] },
  { title: "편집 도구", names: ["captions-picker", "motion-picker", "cut-timeline", "audio"] },
  { title: "채널", names: ["insight"] },
  { title: "", names: ["settings"] },
];

// Routes kept for links from other screens but left out of the sidebar: the board itself is reached through the
// video list, and draft/blockers/approval/confirm open from the board when that video needs them.
const HIDDEN = new Set(["evidence", "board", "draft", "blockers", "approval", "confirm"]);

const known = new Set([...NAV_GROUPS.flatMap((g) => g.names), ...HIDDEN]);
const available = new Set(featureRoutes.map((r) => r.name));
const extra = featureRoutes
  .map((r) => r.name)
  .filter((n) => !known.has(n))
  .sort();
const groups = NAV_GROUPS.map((g, i) => ({
  title: g.title,
  names: [...g.names.filter((n) => available.has(n)), ...(i === NAV_GROUPS.length - 2 ? extra : [])],
})).filter((g) => g.names.length > 0);

const NAV_ICON: Record<string, LucideIcon> = {
  board: LayoutGrid,
  order: Plus,
  draft: FileText,
  approval: ClipboardCheck,
  confirm: CheckCheck,
  blockers: CircleAlert,
  settings: Settings2,
  insight: ChartNoAxesCombined,
  "captions-picker": Captions,
  "motion-picker": Layers,
  "cut-timeline": Scissors,
  audio: AudioLines,
};

function NavIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <Icon className="nav-icon" strokeWidth={1.75} aria-hidden="true" />;
}

const VIDEO_STATUS: Record<string, string> = {
  producing: "제작 중",
  awaiting_draft: "초안 확정 대기",
  uploading: "업로드 중",
  awaiting_approval: "승인 대기",
  publishing: "게시 중",
  published: "게시됨",
  done: "끝",
};

/** One sidebar item per video (a Linear project); picking one opens that video's board. */
function VideoNav() {
  const { data } = useApi<VideoList>("/videos");
  const videos = data?.videos ?? [];
  return (
    <div className="nav-group" data-testid="video-nav">
      <div className="nav-title">영상</div>
      {videos.length === 0 && <div className="nav-empty muted">아직 영상이 없습니다</div>}
      {videos.map((v) => (
        <NavLink key={v.id} to={`/board/${v.id}`} className="nav-item" title={VIDEO_STATUS[v.status] ?? v.status}>
          <span className={`dot-state video-${v.status}`} aria-hidden="true" />
          <span className="nav-item-name">{v.title ?? v.source.path.split("/").pop()}</span>
        </NavLink>
      ))}
    </div>
  );
}

function SseBadge() {
  const status = useSseStatus();
  return (
    <span className={`sse sse-${status}`} data-testid="sse-status" title="서버 실시간 연결">
      <span className="dot" aria-hidden="true" />
      {status}
    </span>
  );
}

const SIDEBAR_KEY = "studio.sidebar.collapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

function TopBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { pathname } = useLocation();
  const [, name = "", ...rest] = pathname.split("/");
  const title = NAV_LABEL[name] ?? name;
  const sub = rest.filter(Boolean);
  return (
    <div className="topbar">
      <button
        type="button"
        className="btn btn-ghost btn-icon"
        onClick={onToggle}
        aria-label={collapsed ? "사이드바 열기" : "사이드바 닫기"}
        aria-expanded={!collapsed}
        title={collapsed ? "사이드바 열기" : "사이드바 닫기"}
        data-testid="sidebar-toggle"
      >
        <NavIcon icon={PanelLeft} />
      </button>
      <span className="topbar-title">{title}</span>
      {sub.map((part) => (
        <span key={part} className="topbar-sub mono">
          <span className="crumb-sep" aria-hidden="true">›</span>
          {part}
        </span>
      ))}
    </div>
  );
}

function Sidebar() {
  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark"><NavIcon icon={Clapperboard} /></span>
        <span className="brand-name">Agent Studio</span>
      </div>
      <nav aria-label="Agent Studio">
        <NavLink to="/" className="nav-item"><NavIcon icon={ArrowLeft} />Theia 영상 편집실</NavLink>
        <VideoNav />
        {groups.map((g) => (
          <div className="nav-group" key={g.names[0]}>
            {g.title && <div className="nav-title">{g.title}</div>}
            {g.names.map((n) => (
              <NavLink key={n} to={`/${n}`} className="nav-item">
                <NavIcon icon={NAV_ICON[n] ?? LayoutGrid} />
                {NAV_LABEL[n] ?? n}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      <div className="sidebar-foot">
        <SseBadge />
      </div>
    </aside>
  );
}

const Cutroom = lazy(() => import("./editor/Studio.tsx"));
const AccountSettings = lazy(() => import('./editor/AccountsPage.tsx'));

export function App() {
  const { pathname } = useLocation();
  if (/^\/editor\/accounts\/?$/.test(pathname)) return (
    <Suspense fallback={<div className="studio-editor-loading" role="status">계정 설정을 여는 중…</div>}><AccountSettings /></Suspense>
  );
  if (pathname === "/" || /^\/editor\/?$/.test(pathname)) {
    return (
      <Suspense fallback={<div className="studio-editor-loading" role="status">편집기를 여는 중…</div>}>
        <Cutroom />
      </Suspense>
    );
  }
  return <OperationsShell />;
}

function OperationsShell() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, c ? "0" : "1");
      } catch {
        // storage blocked: the choice lasts until reload
      }
      return !c;
    });
  return (
    <SseProvider>
      <BlockerNotifier />
      <div className={`shell${collapsed ? " sidebar-collapsed" : ""}`}>
        {!collapsed && <Sidebar />}
        <div className="content">
          <TopBar collapsed={collapsed} onToggle={toggle} />
          <main>
            <Suspense fallback={<p className="muted">불러오는 중…</p>}>
              <Routes>
                <Route path="/" element={<Navigate to="/board" replace />} />
                {featureRoutes.map((r) => (
                  <Route key={r.name} path={r.path} element={<r.Component />} />
                ))}
                <Route path="*" element={<p className="muted">없는 화면입니다.</p>} />
              </Routes>
            </Suspense>
          </main>
        </div>
      </div>
    </SseProvider>
  );
}
