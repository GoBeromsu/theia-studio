# Cutroom 디자인 시스템

Cutroom 편집기(`apps/web/src/editor`) 화면을 만들 때 따르는 규칙이다. 값은 `tokens.css` 한 곳에만 있고, `scripts/check-editor-css.mjs`가 나머지 스타일시트를 검사한다. 컴포넌트는 `apps/web/src/editor/ui`의 키트를 쓴다. 아래 `컴포넌트` 표의 클래스는 키트로 옮기기 전 화면의 것이다.

## 원칙

1. 화면의 주인공은 영상이다. 크롬은 무채색이고, 색은 클립과 시간 표시에만 쓴다.
2. 색, 반경, 글꼴, 그림자는 토큰으로만 쓴다. 새 값이 필요하면 `tokens.css`에 두 테마 모두 추가한다.
3. 패널은 서로 붙어 있고 1px 선으로 나눈다. 카드 안에 카드를 넣지 않는다.
4. 선택은 흰색 테두리, 시간은 파란색이다. 파란색을 다른 뜻으로 쓰지 않는다.
5. 글자는 12px, 컨트롤은 26px이다. 크게 만들어 강조하지 않는다.
6. 라벨은 짧은 명사나 동사로 쓴다. 설명문은 동의가 필요한 사실이나 비활성 이유를 알릴 때만 한 줄로 쓴다.
7. 번인 자막과 모션 그래픽은 FFmpeg 출력과 같아야 하므로 테마의 영향을 받지 않는다.

## 테마

테마는 `dark`(기본)와 `grey` 두 가지다. 선택은 `localStorage`의 `studio.editor.theme`에 저장한다. `theme.ts`가 `<html data-ed-theme="grey">`를 붙이고, `tokens.css`가 그 아래의 `.ed-app` 토큰을 바꾼다. 기본 테마일 때는 속성도 저장 키도 남기지 않는다. 한 루트만 고정하려면 `.ed-app[data-theme="dark|grey"]`를 쓴다.

`grey` 값은 Editroom `Theme.swift`의 `Palette.grey`에서 가져왔다. `dark`는 Cutroom이 쓰던 값을 그대로 둔 것이고, Editroom `Palette.dark`와 같은 계열이다.

### 색 토큰

| 토큰 | 쓰임 | dark | grey | grey 값의 출처 (Editroom) |
| --- | --- | --- | --- | --- |
| `--c-gap` | 패널 사이, 모니터 바탕 | `#080808` | `#1c1c1c` | `grey.bg` |
| `--c-panel` | 패널 본문 | `#141414` | `#232323` | `grey.panel` |
| `--c-head` | 패널 머리, 툴바 | `#141414` | `#232323` | `grey.panel` |
| `--c-field` | 입력, 우물 | `#0c0c0c` | `#1f1f1f` | `grey.lane` (아래 설명) |
| `--c-raise` | 버튼, 호버 | `#1f1f1f` | `#2d2d2d` | `grey.raised` |
| `--c-raise-2` | 눌림, 켜진 토글 | `#2b2b2b` | `#383838` | `grey.well` |
| `--c-line` | 패널 안 구분선 | `#232323` | `#313131` | `Hairline.solidColor` 계산값 |
| `--c-line-2` | 컨트롤 테두리 | `#343434` | `#444444` | `grey.outline`, `grey.clipStroke` |
| `--c-text` | 본문, 선택 테두리, 주 버튼 바탕 | `#e6e6e6` | `#f2f2f0` | `grey.text` |
| `--c-text-2` | 라벨, 보조 글자 | `#9b9b9b` | `#a6a6a2` | `grey.textDim` |
| `--c-text-3` | 가장 흐린 글자 | `#808080` | `#8c8c89` | `grey.textFaint`를 밝힘 (아래 설명) |
| `--c-accent` | 플레이헤드, In/Out, 포커스 링 | `#4c8dff` | `#5b9bf0` | 파란 마커 색 |
| `--c-accent-hi` | 강조된 시간 표시 | `#74a7ff` | `#8ab8f5` | `--c-accent`에서 유도 |
| `--c-accent-wash` | In/Out 구간 띠 | `#4c8dff24` | `#5b9bf02e` | `--c-accent`에서 유도 |
| `--c-danger` | 오류, 삭제 확인 | `#e5645a` | `#f0776c` | Cutroom 값을 밝힘 |
| `--c-ok` | 성공 | `#58b37a` | `#6cc08b` | 초록 마커 색 |
| `--c-warn` | 경고 | `#e0a64a` | `#f2b33d` | 노란 마커 색 |

레인 색은 두 테마가 같다. Editroom도 클립은 모든 테마에서 같은 색으로 둔다. 클립 위의 이름과 파형이 어느 테마에서나 똑같이 읽히기 때문이다.

| 레인 | 선 | 바탕 |
| --- | --- | --- |
| 영상 `--c-video` | `#5b63c9` | `#2b2e5c` |
| 오디오 `--c-audio` | `#2f9e73` | `#17382c` |
| 자막 `--c-caption` | `#c98a3a` | `#4a3520` |
| 그래픽 `--c-graphic` | `#c05a93` | `#4a2439` |

파형 색은 테마마다 따로 둔다. 형광 초록은 어디에도 쓰지 않는다. 대사 파형은 무채색에 가까운 청회색이고 음악 파형은 채도를 낮춘 보랏빛 회색이다. 각 파형은 자기 레인 바탕 위에서 3:1 이상이다.

| 토큰 | 쓰임 | dark | grey |
| --- | --- | --- | --- |
| `--c-wave`, `--c-wave-bg` | A1 대사 파형과 그 바탕 | `#8ea0b6`, `#1c222b` | `#9aabbf`, `#262c35` |
| `--c-music`, `--c-music-bg` | A2 음악 파형과 그 바탕 | `#a498bd`, `#25212f` | `#b0a5c7`, `#2f2a39` |

Editroom과 다르게 정한 곳은 세 가지다.

- 강조색. Editroom은 주황(`#FF4A1C`)이고 Cutroom은 파랑이다. 파랑을 시간 표시에만 쓰는 규칙을 유지했다.
- 입력 바탕. Editroom의 `field`는 패널보다 밝다. Cutroom의 입력은 패널보다 어두운 우물이라서 `grey.lane`을 썼다.
- 흐린 글자. `grey.textFaint`(`#6f6f6c`)는 패널 위에서 3.12:1이다. 12px 글자에 쓰기 때문에 4.5:1이 되도록 밝혔다. 같은 이유로 dark의 `--c-text-3`도 `#636363`(3.07:1)에서 `#808080`으로 올렸다.

### 대비

WCAG 2.1 계산식으로 구한 값이다. `theme.test.ts`가 같은 계산으로 기준을 지킨다.

| 글자 | 테마 | gap | panel | field | raise | raise-2 |
| --- | --- | --- | --- | --- | --- | --- |
| `--c-text` | dark | 16.05 | 14.76 | 15.67 | 13.21 | 11.34 |
| `--c-text` | grey | 15.20 | 14.02 | 14.70 | 12.29 | 10.46 |
| `--c-text-2` | dark | 7.21 | 6.63 | 7.04 | 5.93 | 5.09 |
| `--c-text-2` | grey | 6.98 | 6.43 | 6.75 | 5.64 | 4.80 |
| `--c-text-3` | dark | 5.07 | 4.66 | 4.95 | 4.17 | 3.59 |
| `--c-text-3` | grey | 5.05 | 4.66 | 4.89 | 4.08 | 3.48 |
| `--c-accent` | dark | 6.26 | 5.76 | 6.11 | 5.15 | 4.42 |
| `--c-accent` | grey | 6.00 | 5.53 | 5.80 | 4.85 | 4.13 |
| `--c-danger` | dark | 6.01 | 5.53 | 5.87 | 4.95 | 4.25 |
| `--c-danger` | grey | 6.14 | 5.66 | 5.93 | 4.96 | 4.22 |

`--c-text-3`은 `--c-raise` 위에서 4.5:1에 못 미친다. 호버된 행이나 버튼 안의 글자에는 `--c-text-2` 이상을 쓴다. 비활성 컨트롤은 일부러 흐리게 두며 기준 대상이 아니다.

### 크기 토큰

| 토큰 | 값 | 쓰임 |
| --- | --- | --- |
| `--r-1` | 3px | 클립, 칩 |
| `--r-2` | 5px | 버튼, 입력 |
| `--r-3` | 8px | 대화상자 |
| `--h-ctl` | 26px | 버튼, 입력, 선택 상자 |
| `--h-head` | 30px | 패널 머리, 툴바, 탭 줄 |
| `--shadow-dialog` | `0 20px 60px #000a` | 대화상자. 유일한 그림자 |

## 글자

글꼴은 `--f-ui` 하나다. 고정폭 글꼴은 쓰지 않는다. 숫자는 `.ed-app`에 걸린 `font-variant-numeric: tabular-nums`로 자리를 맞춘다. 타임코드 `HH:MM:SS:FF`도 같은 글꼴이다.

| 토큰 | 크기 | 굵기 | 쓰임 |
| --- | --- | --- | --- |
| `--fs-1` | 11px | 400, 500 | 라벨, 메타, 눈금, 대화상자 구역 이름 |
| `--fs-2` | 12px | 400, 500 | 본문, 버튼, 입력 |
| `--fs-3` | 13px | 600 | 패널 제목, 대화상자 제목, 앱 이름 |

줄 높이는 본문 1.4, 한 줄짜리 컨트롤 1이다. 자간은 0이다. 대문자 변환은 쓰지 않는다. 타임라인의 9px, 10px 배지 두 곳은 토큰 밖의 크기이며 늘리지 않는다.

### 번인 자막과 글꼴

UI 글꼴 규칙은 번인 자막과 모션 그래픽에 적용하지 않는다. 이 둘은 내보낸 영상과 같아야 하므로 서버의 글꼴 라이브러리를 쓴다.

- 함께 넣은 글꼴은 Pretendard, Inter, IBM Plex Sans KR, JetBrains Mono 네 가지이고 모두 OFL이다. 파일과 라이선스는 `apps/server/fonts/`에 있다. 사용자가 올린 TTF, OTF(20MB 이하)는 데이터 폴더의 `fonts/`에 저장한다. 웹은 `GET /editor/fonts`로 목록을 읽어 `@font-face`(font-display: block)로 붙이고, 글자 폭 표를 받아 내보내기와 같은 줄바꿈을 계산한다. 표가 아직 없으면 `data-metrics="estimate"`로 표시한다.
- 자막 프리셋은 `contracts/editor-captions.ts`의 `CAPTION_PRESETS` 열 가지다. 새 프로젝트는 `word-pop`(굵은 흰 글자, 두꺼운 검은 외곽선, 지금 말하는 단어 뒤의 진홍 상자, 번역이 있으면 두 줄)으로 시작하고, 첫 번째 대안은 `frost`(왼쪽 아래 반투명 둥근 상자)다. `captionStyle`이 없는 기존 프로젝트와 예제는 예전 모습(`clean-bottom`)을 그대로 쓴다.
- 단어 강조 시점은 단어 타임스탬프가 없어서 자막 구간을 글자 수 비율로 나눈 추정값이다. 툴팁에 추정이라고 적는다.
- 모니터의 자막은 `CaptionLayer`(SVG, 출력 픽셀 좌표)가 그린다. 글꼴, 크기, 색, 외곽선, 강조색은 프리셋 값이 SVG 속성으로 들어가므로 테마 토큰과 CSS 검사의 대상이 아니다. `caption-layer.css`는 위치와 커닝 끄기만 정한다.

## 간격

4px 단위로 쓴다.

| 값 | 쓰임 |
| --- | --- |
| 4px | 라벨과 입력 사이, 아이콘 버튼 사이 |
| 8px | 한 줄의 컨트롤 사이, 필드 사이 |
| 10px | 패널 안쪽 여백, 버튼 좌우 여백 |
| 12px, 14px | 대화상자 구역의 위아래, 좌우 여백 |
| 1px | 패널과 구역 사이의 선. 틈은 두지 않는다 |

배치는 상단 바 40px, 왼쪽 패널 260px, 오른쪽 패널 300px, 타임라인 300px, 하단 상태 줄 22px이다.

## 컴포넌트

| 컴포넌트 | 클래스 | 규칙 |
| --- | --- | --- |
| 주 버튼 | `.ed-primary`, `.xd-btn.primary`, `.dk-btn.primary` | 바탕 `--c-text`, 글자 `--c-gap`, 600. 한 화면에 하나 |
| 보조 버튼 | `.ed-secondary`, `.xd-btn`, `.dk-btn` | 바탕 `--c-raise`, 테두리 없음 |
| 아이콘 버튼 | `.ed-mini`, `.ed-mon-btn`, `.ed-tl-tool` | 26px 정사각, 바탕 없음, `title`로 이름 표시. 새로 만들 때는 키트의 `IconButton` |
| 내보내기 | `.ed-export` | 흰 알약. 알약 모양은 이 버튼 하나뿐 |
| 필드 | `.ed-fields`, `.ed-field-pair`, `.xd-f`, `.dk-field` | 라벨 11px `--c-text-2`가 위, 입력은 `--c-field` 바탕에 1px `--c-line` |
| 탭 | `.ed-tabs` | 30px 글자 탭. 켜진 탭은 `--c-text`와 1.5px 밑줄 |
| 패널 머리 | `.ed-panel-bar`, `.dk-title`, `.ed-frame-head` | 30px, 제목 12px/600, 아이콘 없음 |
| 목록 행 | `.cd-line`, `.ed-cue`, `.ed-project-list` 행 | 1px 선으로 구분, 호버 `--c-raise`, 선택 1.5px 흰 테두리 |
| 미디어 항목 | `.ed-asset`, `.ed-thumb` | 16:9 썸네일, 길이는 썸네일 오른쪽 아래, 이름 11px 한 줄 |
| 대화상자 | `.ed-dialog`, `.ed-dialog-head`, `.xd`, `.xd-head`, `.xd-sec`, `.ed-graphic-inspector` | 반경 8px, `--shadow-dialog`, 구역은 1px 선과 11px 구역 이름으로 구분 |
| 툴바 | `.ed-tl-toolbar`, `.ed-tl-tools`, `.ed-mon-bar`, `.ed-mon-transport` | 30px, 묶음은 1px 세로선으로 구분, 테두리 상자 없음 |
| 클립 | `.ed-tl-clip`, `.ed-tl-caption`, `.ed-tl-graphic`, `.ed-tl-audio` | 반경 3px, 레인 색, 선택은 `.ed-tl-clip-selected`의 흰 테두리 |
| 시간 표시 | `.ed-tl-head`, `.ed-tl-range`, `.ed-tl-pennant`, `.ed-mon-now` | `--c-accent` |
| 알림 | `.ed-toast`, `.ed-alert`, `.xd-err`, `.dk-err` | 오류만 `--c-danger`. 나머지는 회색 글자 |
| 테마 선택 | `ThemeSwitch` (`.ed-fields.ed-theme`) | 설정 대화상자의 필드 한 줄 |

내보내기 대화상자에는 `음량 맞춤` 선택 상자(끔, −14 LUFS · YouTube, −16, −23)와 `편집 목록 내려받기` 링크(OTIO, EDL)가 있다. 음량 값은 `project.loudness`에 저장하며 끔이면 필드를 두지 않는다. 편집 목록은 저장된 편집본 기준이다.

## UI 키트

새 화면과 옮기는 화면은 `apps/web/src/editor/ui`의 키트로 만든다. shadcn/ui 컴포넌트 소스를 가져와 Radix 프리미티브와 Tailwind v4 유틸리티로 구성했고, 색과 크기는 `tokens.css`의 토큰만 쓴다. 사용 규칙은 `apps/web/src/editor/ui/README.md`에 있다.

```tsx
import { Button, IconButton, Tip, Dialog, DialogContent } from './ui/index.ts';
```

편집기 루트 바로 안에 `UIProvider`를 한 번 둔다. 툴팁 시간, 단축키 칩에 쓰는 키맵, 토스트 자리를 여기서 받는다.

### 컴포넌트 목록

| 컴포넌트 | 기반 | 쓰임 | 규칙 |
| --- | --- | --- | --- |
| `Button` | shadcn Button (cva) | 한두 단어짜리 동작 | 26px, 12px/500. `primary`는 한 화면에 하나 (`--c-text` 바탕, 600) |
| `IconButton` | Button + Tooltip | 아이콘만 있는 동작과 토글 | 26px 정사각. `label`이 툴팁과 `aria-label`이 된다. `pressed`는 `aria-pressed` |
| `Tip`, `TooltipProvider` | Radix Tooltip | 짧은 이름과 단축키 칩 | 300ms 뒤에 열리고, 옆 컨트롤로 옮기면 바로 열린다. 11px. 터치에서는 열지 않는다 |
| `Kbd` | | 단축키 칩 | 글자는 `keymap.displayCombo`에서 온다 |
| `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | Radix Tabs | 한 영역의 패널 전환 | 30px 줄, 켜진 탭은 `--c-text`와 1.5px 밑줄 |
| `Segmented` | Radix RadioGroup | 2~5개 중 하나 (도구, 역할, 보기) | `radiogroup`. 화살표 키로 옮기며 고른다 |
| `Dialog`, `DialogContent`, `DialogSection`, `DialogBody`, `DialogFooter` | Radix Dialog | 모달 작업 | `role="dialog"`, `aria-modal`, Esc, 포커스 가둠, 닫으면 연 곳으로 포커스 복귀. 반경 8px, `--shadow-dialog` |
| `Popover` | Radix Popover | 트리거 옆의 작은 선택 창 | `--c-raise` 바탕, 1px `--c-line-2`, 그림자 없음 |
| `DropdownMenu`, `ContextMenu` | Radix Menu | 동작 목록 | 항목 26px. `action`을 주면 오른쪽에 단축키를 보인다. 삭제는 `danger` |
| `Select` | Radix Select | 목록에서 하나 | 26px, `--c-field` 바탕. 값은 빈 문자열을 쓰지 않는다 |
| `Slider` | Radix Slider | 범위 안의 숫자 | 끄는 동안 `onValueChange`, 놓을 때 `onValueCommit` 한 번. `resetTo`는 더블 클릭 초기화 |
| `Switch` | Radix Switch | 바로 적용되는 설정 | 28x16px |
| `Checkbox` | Radix Checkbox | 동의, 여러 개 선택 | 14px |
| `Input`, `Textarea`, `Field` | | 글자 입력과 라벨 | 라벨 11px `--c-text-2`가 위, 입력은 `--c-field`에 1px `--c-line` |
| `ScrollArea` | Radix ScrollArea | 스크롤 영역 | 호버할 때만 보이는 얇은 막대 |
| `Separator` | Radix Separator | 툴바 묶음, 구역 구분 | 1px `--c-line` |
| `Command`, `CommandDialog` | cmdk | 명령 팔레트 | 검색 줄 36px, 항목 26px |
| `toast()`, `Toaster` | Radix Toast | 이미 일어난 일의 한 줄 알림 | 아래 가운데, 최대 3개. 오류만 `--c-danger` |
| `Skeleton` | | 불러오는 동안의 자리 | `--c-raise` 블록, 움직임 없음 |
| `EmptyState` | | 빈 화면 | 아이콘 하나, 한 줄, 동작 하나 |

아이콘은 `lucide-react`만 쓴다. 컨트롤 안에서는 16px, 선 굵기 1.75로 맞춰진다. 포커스는 1px `--c-accent` 테두리다.

### 툴팁 문구

- 짧은 명사나 동사구로 쓴다 (`분할`, `리플 삭제`). 문장으로 쓰지 않고 마침표를 붙이지 않는다.
- 단축키는 손으로 적지 않는다. `action="edit.split"`처럼 `keymap.ts`의 동작 id를 넘기면 현재 키가 칩으로 붙고, 키를 바꾸면 칩도 바뀐다.
- 아이콘만 있는 컨트롤에는 반드시 툴팁과 `aria-label`이 있다. `IconButton`을 쓰면 둘 다 `label`에서 나온다.
- 비활성 `IconButton`도 툴팁을 보인다.

### shadcn 변수와 Tailwind 매핑

shadcn 변수는 `tokens.css` 끝의 `.ed-app` 블록에 토큰의 별칭으로만 둔다. 값이 없으므로 두 테마를 그대로 따른다.

| shadcn 변수 | 토큰 | Tailwind 색 이름 |
| --- | --- | --- |
| `--background`, `--card` | `--c-panel` | `background`, `card` |
| `--foreground`, `--card-foreground`, `--popover-foreground`, `--secondary-foreground`, `--accent-foreground` | `--c-text` | `foreground` 등 |
| `--popover`, `--secondary`, `--muted` | `--c-raise` | `popover`, `secondary`, `muted` |
| `--accent` | `--c-raise-2` | `accent` |
| `--muted-foreground` | `--c-text-2` | `muted-foreground` |
| `--primary` | `--c-text` | `primary` |
| `--primary-foreground` | `--c-gap` | `primary-foreground` |
| `--destructive` | `--c-danger` | `destructive` |
| `--border` | `--c-line` | `border` |
| `--input` | `--c-line-2` | `input` |
| `--ring` | `--c-accent` | `ring` |
| `--radius` | `--r-2` | `rounded-md` |

shadcn의 `--accent`는 호버 바탕이라는 뜻이고 Cutroom의 `--c-accent`(시간의 파랑)와 다르다. 파랑은 Tailwind에서 `time`이라는 이름으로 쓴다 (`bg-time`, `text-time`, `bg-time-wash`).

`tailwind.css`의 `@theme inline`이 토큰에 Tailwind 이름을 붙인다. 기본 팔레트와 preflight는 넣지 않았으므로 토큰에 없는 색(`bg-red-500`)은 만들어지지 않는다.

| Tailwind | 토큰 |
| --- | --- |
| `bg-gap`, `bg-panel`, `bg-head`, `bg-field`, `bg-raise`, `bg-raise-2` | `--c-gap` … `--c-raise-2` |
| `border-line`, `border-line-2` | `--c-line`, `--c-line-2` |
| `text-fg`, `text-fg-2`, `text-fg-3` | `--c-text`, `--c-text-2`, `--c-text-3` |
| `time`, `time-hi`, `time-wash` | `--c-accent`, `--c-accent-hi`, `--c-accent-wash` |
| `danger`, `ok`, `warn` | `--c-danger`, `--c-ok`, `--c-warn` |
| `video`, `video-bg`, `audio`, `audio-bg`, `caption`, `caption-bg`, `graphic`, `graphic-bg` | 레인 색 |
| `text-xs`, `text-sm`, `text-base` | `--fs-1` 11px, `--fs-2` 12px, `--fs-3` 13px |
| `rounded-sm`, `rounded-md`, `rounded-lg` | `--r-1`, `--r-2`, `--r-3` |
| `h-(--h-ctl)`, `h-(--h-head)` | 26px, 30px |
| `shadow-[var(--shadow-dialog)]` | 대화상자 그림자. 다른 그림자 유틸리티는 쓰지 않는다 |
| 간격 `p-1`, `gap-2`, `px-2.5` | 4px 단위 (`--spacing: 4px`) |
| `md:`, `lg:` | 830px, 1180px |

### 기존 페이지와 섞이지 않게 한 방법

- 유틸리티는 모두 `.ed-app:not(#\#) .flex` 꼴로 나온다. 편집기 밖(`/board` 등)에서는 어떤 유틸리티도 적용되지 않는다. preflight가 없어 기존 페이지의 요소 기본값도 그대로다.
- `:not(#\#)`은 우선순위를 올리는 용도다. 유틸리티가 기존 `styles.css`의 `button`, `input`, `label` 규칙과 편집기의 클래스 규칙을 이긴다. 인라인 스타일에는 진다.
- 키트 요소에는 `data-ui`가 붙고, 이 속성에 건 리셋이 기존 요소 스타일을 지운다.
- Radix 포털은 `<body>`가 아니라 `.ed-app` 안의 `.ed-portal` 층에 그린다 (`ui/portal.ts`). 토큰이 `.ed-app`에 정의되어 있어서, 대화상자, 팝오버, 메뉴, 선택 목록, 툴팁이 현재 테마를 그대로 받는다.
- `.ed-app` 안에서는 shadcn 별칭이 기존 페이지의 같은 이름 변수(`--border`, `--accent`, `--radius`)를 덮는다. 편집기에서 기존 `var(--radius)`를 받던 요소의 반경이 6px에서 5px(`--r-2`)로 바뀌었다.
- Tailwind는 `src/editor`의 `ts`, `tsx`를 읽는다. `hidden`, `grid`, `block`, `table`처럼 유틸리티와 이름이 같은 단어를 직접 만든 클래스 이름으로 쓰지 않는다.

## 상태

| 상태 | 표현 |
| --- | --- |
| 기본 | 보조 버튼 `--c-raise`, 아이콘 버튼 바탕 없음 |
| 호버 | `--c-raise` (이미 `--c-raise`이면 `--c-raise-2`) |
| 눌림, 켜진 토글 | `--c-raise-2` 바탕에 `--c-text` |
| 선택 | 1.5px `--c-text` 테두리 (클립, 미디어, 자막 행) |
| 포커스 | 1px `--c-accent` 테두리 |
| 비활성 | 불투명도를 낮춘다. 이유가 분명하지 않으면 `title`이나 한 줄 글로 알린다 |
| 진행 | 2px 막대. 채운 쪽 `--c-text`, 남은 쪽 `--c-raise-2` |
| 오류 | `--c-danger` 글자. 바탕과 아이콘은 넣지 않는다 |

전환 시간은 120ms 이하이다.

## 해야 할 것과 하지 말 것

| 한다 | 하지 않는다 |
| --- | --- |
| 패널 하나에 제목 하나 | 대문자에 자간을 넓힌 머리말 (SOURCE BIN, INSPECTOR) |
| 무채색 크롬 | 따뜻한 베이지나 호박색 바탕, 강조색을 여기저기 쓰기 |
| UI 글꼴과 tabular-nums | 고정폭 글꼴 |
| 짧은 라벨 (리플 삭제, 구간 재생) | 컨트롤 아래의 설명 문단, 해요체 문장 |
| 1px 선과 여백으로 구분 | 카드 안의 카드, 테두리 두른 통계 타일 |
| 회색 글자로 상태 표시 | 상태 점, 배지, 제목 옆 개수 표시 |
| 12px 글자와 26px 컨트롤 | 15px 이상 글자, 40px 이상 버튼 |
| 하단 줄 하나 | 겹치는 상단, 하단 바 |
| 아이콘은 아이콘 전용 버튼과 재생 조작에만 | 제목과 글자 버튼 앞의 장식 아이콘 |
| 대화상자 그림자 하나 | 그라디언트, 광채, 배경 흐림, 그 밖의 그림자 |

오른쪽 열이 생성된 UI에서 자주 보이는 흔적이다. 새 화면을 만들면 이 목록과 대조한다.

## 검사

```sh
pnpm lint:cutroom-css
```

`scripts/check-editor-css.mjs`는 `apps/web/src/editor`의 모든 CSS를 읽고 다음을 오류로 낸다. 오류마다 고치는 방법이 함께 나온다.

| 규칙 | 걸리는 것 | 고치는 방법 |
| --- | --- | --- |
| `raw-color` | `#hex`, `rgb()`, `hsl()`, 색 이름 | `var(--c-…)`. 옅은 색은 토큰에 `color-mix`를 쓴다 |
| `font-family` | `var(--f-ui)`가 아닌 글꼴 | `var(--f-ui)` 또는 `inherit` |
| `uppercase` | `text-transform: uppercase` | 지운다 |
| `box-shadow` | 대화상자 그림자가 아닌 그림자 | 지우거나 `var(--shadow-dialog)` |
| `stale-exception` | 더는 맞는 곳이 없는 예외 | 예외 목록에서 지운다 |

예외는 스크립트의 `EXCEPTIONS`에 파일, 선택자, 규칙, 이유를 적은 것만 인정한다.

| 파일 | 선택자 | 규칙 | 이유 |
| --- | --- | --- | --- |
| `tokens.css` | 전체 | `raw-color` | 색을 정의하는 곳 |
| `motion.css` | `.ed-motion-text` | `font-family` | 번인 그래픽은 내보내기와 같은 글꼴을 쓴다 |
| `monitor.css` | `.ed-mon-output` | `raw-color` | 화면의 검정. 테마와 무관하다 |
| `monitor.css` | `.ed-mon .ed-mon-video` | `raw-color` | 레터박스의 검정 |
| `monitor.css` | `.ed-mon-captions` | `raw-color`, `font-family` | 번인 자막의 흰색과 글꼴 |
| `monitor.css` | `.ed-mon-captions span` | `raw-color` | 번인 자막의 상자 |

## 규칙의 출처

| 규칙 | 출처 |
| --- | --- |
| 무채색 단계, grey 테마 값, 흰 선택 테두리, 흰 알약 내보내기, 테마와 무관한 클립 색 | Editroom `Editroom/UI/Theme.swift` |
| 1px 실선 구분선 (투명도 대신 섞은 색) | Editroom `Hairline.solidColor` |
| 120ms 호버 전환, 호버 때만 드러나는 아이콘 버튼 바탕 | Editroom `IconButton` |
| 레인별 색 (영상 파랑, 오디오 초록) | Premiere 관례, Editroom `clipType` |
| 타임코드 표기, 도구 이름 (분할, 리플 삭제), 툴바 30px | Premiere, CapCut 관례 |
| 왼쪽 속성 패널, 가운데 미리보기, 아래 타임라인. 상단 바에 제목과 내보내기 | CleanShot X 편집기 관찰, Editroom |
| 브랜드 색 없이 중립색과 기본 컨트롤 | CleanShot X 자산 관찰 (이름 붙은 색이 4개뿐) |
| 날것의 색을 금지하고 오류에 고치는 방법을 적는 검사 | shadcn-ui/lint `no-raw-colors` |
| 키트 컴포넌트의 구조와 변형 이름 | shadcn/ui 컴포넌트 소스 (MIT), Radix Primitives (MIT), cmdk (MIT) |
| 툴팁의 짧은 이름과 단축키 칩, 16px 아이콘 | Editroom의 툴팁과 `IconButton` |
| 토큰을 한 파일에 두고 테마별 값을 표로 관리 | StyleGallery의 DTCG 토큰 구성 (아이디어만 참고) |
| 생성된 UI의 흔적 목록 | 소유자 리뷰 (`SPEC.md`) |

Recordly(AGPL-3.0)는 코드를 가져오지 않았다.

## 크레딧

grey 테마의 색 값은 Editroom(`robbietilton/Editroom`)의 `Editroom/UI/Theme.swift`에서 가져왔다. Editroom은 MIT 라이선스이며 고지문은 다음과 같다.

```text
MIT License

Copyright (c) 2026 Wonder Assembly LLC

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
