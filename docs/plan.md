# 작업 계획: 유튜브 에이전트 스튜디오 (가칭)

- Status: **approved (2026-11-14)**
- 작성: Planner, 2026-11-14 (3차 개정: 2차 Architect A1-A10, Critic C1-C14에 이어 3차 X1-X5, Y1-Y11 반영, 3차 검토 K1-K8, R1-R7을 승인 시점에 병합. 승인 뒤 소유자 결정(2026-11-14) 반영. 반영 내역은 12장)
- 입력 스펙: `.omc/specs/deep-interview-youtube-agent-studio.md` (이하 "스펙")
- 넘겨받을 기존 경로: `~/.claude/plugins/cache/bstack/bstack/13.1.0/skills/publish/youtube-upload/` (이하 `YU/`)
- 모드: 합의 계획(Planner → Architect → Critic), SHORT. 단, 공개 전환과 영상 삭제처럼 되돌릴 수 없는 동작이 있어 8장에 사전 실패 시나리오(pre-mortem) 3개를 함께 둔다.

---

## 1. Requirements Summary

녹화본 하나를 넣으면 에이전트가 편집부터 비공개 업로드까지 스스로 끝내고, 소유자가 승인 버튼을 한 번 누르면 공개 전환, 고정 댓글, 최종 화면, 관련 영상, 쇼츠 게시까지 마치는 웹 앱을 만든다. 소유자 기기에 설치해 혼자 쓴다.

| 묶음 | 핵심 요구 | 스펙 근거 |
|---|---|---|
| 제작(production) | 전사, 컷, 오디오, 자막, 모션 그래픽, 썸네일, 제목과 설명, 검토, 최종 렌더, 쇼츠. 품질은 지금 bstack 결과보다 나아야 한다 | 스펙 33, 52-54행 |
| 게시(publishing) | 비공개 업로드까지는 자동. 공개는 최종 승인 뒤에만. 개인정보, 인증, 정책 문제는 업로드 전에 소유자에게 알리고 문제마다 예/아니오를 묻는다(2026-11-14 소유자 결정, C6). 기계 검사 실패는 승인 버튼을 잠근다. 게시 후 항목마다 유튜브에서 다시 읽어 확인 | 스펙 56-62행 |
| 보드(board) | 영상마다 고정된 카드 묶음과 카드 사이 연결을 보여 준다. 수동 카드 생성과 연결 편집은 없다 | 스펙 46-50행 |
| 작업자 연결(agent-link) | 소유자가 이미 로그인해 둔 `claude`, `codex` CLI를 작업자로 쓴다. 앱은 일을 넘기고 결과를 받기만 한다. 나중에 API 키 방식으로 바꿀 수 있어야 한다 | 스펙 36, 75행 |
| 웹 앱(web-app) | 주문, 초안 검토, 후보 선택, 최종 승인 화면 | 스펙 37행 |
| 메타 레이어(insight) | 레퍼런스 채널의 터진 영상 점수와 공통 패턴, 비슷한 채널 발굴, 내 채널 카드 그리드, 클릭률과 시청 지속률 그래프, 진단, 다음 영상 후보의 근거 표시, 주제 추천과 편집 스타일 후보 | 스펙 64-70행, 158행 |

카드 규칙(스펙 49행): 앞 카드가 끝나야 시작, 검증을 통과해야 완료, 검증 3번 실패하면 소유자에게 넘김. 다시 주문하면 그 카드와 딸린 카드만 다시 돈다(스펙 47행). 단, 이 계획은 "딸린 카드"를 **입력이 실제로 바뀐 딸린 카드**로 좁힌다(4.5 조기 차단). 결과가 같으면 아래로 번지지 않는다.

빌드 방식: 볼트와 분리된 새 비공개 GitHub 저장소(Orca로 만듦)에서 여러 코딩 에이전트가 병렬 worktree로 개발한다. 이 계획 세션은 오케스트레이션만 맡는다. 그래서 이 계획은 "공유 계약을 먼저 얼리고, 디렉터리 소유권으로 나눠 병렬로 만든다"는 모양으로 짰다.

---

## 2. RALPLAN-DR 요약

### Principles (원칙)

1. **계약 먼저, 병렬은 그 뒤에.** 카드 결과물, 편집 목록(EDL), 작업자 연결부, 저장소 스키마, 상태 기계, 게시 관문, 카드 실행 함수, 미디어 도구 입출력, 검증 판정, 카드 목록, 외부 연결 인터페이스, 확장 지점을 wave 0a에서 정하고 얼린다(C1-C13). 스파이크 결과를 기다리는 계약 일부는 "잠정"으로 표시하고 정해진 절차로만 바꾼다(5.2). 이후 작업은 계약만 보고 각자 만든다.
2. **결정적 처리 먼저, LLM은 그다음.** 측정할 수 있는 것(음량, 무음, 자막 타이밍, 할당량, 점수)은 코드가 계산하고, 에이전트는 판단과 후보 생성만 맡는다(스펙 151행 설계 2).
3. **되돌릴 수 없는 동작은 코드가 막는다.** 공개 전환, 영상 삭제, 자동 더빙 변경은 프롬프트가 아니라 게시 모듈의 관문 함수가 승인 기록을 확인한 뒤에만 실행한다(`YU/references/run-gates.md:76-82`의 방식을 코드 경계로 옮긴다). 작업자 CLI는 네트워크와 비밀값에 닿지 못하게 가둔다(4.5 규칙 7).
4. **증거가 남아야 완료.** 카드는 결과물 파일의 sha256과 검사 결과 JSON을 남겨야 완료다(`YU/references/run-gates.md:3`, `:60`). 게시 항목은 유튜브에서 다시 읽은 값이 있어야 완료다(스펙 60행).
5. **첫 버전은 혼자 쓰는 로컬 앱.** 로그인, 계정, 결제, 다중 사용자, 범용 칸반은 만들지 않는다(스펙 80-85행). 앱 안에는 로그인 화면도 인증 단계도 없다. 작업자는 소유자가 이미 로그인해 둔 `claude`, `codex` CLI이고, 유튜브 API 같은 외부 자격 증명은 설정 단계에서 오케스트레이터가 한 번 받아 둔다(5.2 설정 단계).

### Decision Drivers (상위 3개)

1. **병렬 개발 속도와 충돌 방지**: 6~7개 에이전트가 동시에 작업해도 계약이 흔들리지 않아야 한다.
2. **게시 안전성**: 승인 전 공개가 단 한 번도 일어나지 않아야 하고, 그것을 자동 테스트로 증명할 수 있어야 한다.
3. **도구 생태계 적합성**: 전사(mlx_whisper), 화자 분리(pyannote)는 Python이고, 모션 그래픽(HyperFrames, HTML)과 보드 화면(React)은 JS/TS 쪽이 강하다.

### Viable Options

#### 축 A. 기술 스택

| 안 | 내용 | 장점 | 단점 |
|---|---|---|---|
| **A1. TS 서버 + Python 미디어 도구 (채택)** | Node(TypeScript) 서버가 오케스트레이션, API, 게시, 브라우저 자동화를 맡고, 미디어 처리는 `uv`로 고정한 Python CLI 도구(JSON 입출력, C9)로 둔다. 계약은 JSON Schema 하나에서 TS 타입과 Python 모델을 생성한다 | HyperFrames(Node 패키지)와 React Flow를 서버, 화면과 같은 언어로 쓴다. Python 쪽은 mlx_whisper, pyannote를 그대로 쓴다. 도구가 CLI라 에이전트가 따로 시험하기 쉽다 | 언어가 둘이라 계약 생성 단계가 하나 더 필요하다. 개발 에이전트가 두 생태계를 다뤄야 한다 |
| A2. Python 단일 스택 | FastAPI + SQLite + Python 오케스트레이터, 화면은 React | 서버와 미디어 코드가 한 언어. Playwright는 Python 바인딩이 있어 스튜디오 자동화도 Python으로 된다. HyperFrames는 A1에서도 별도 프로세스로 부르므로 A2의 추가 비용은 생각보다 작다 | 화면(React)은 어차피 TS라 언어 둘은 그대로다. 그런데 계약 생성 장치가 없으면 서버-화면 사이 타입이 손으로 맞춰진다. HyperFrames 렌더를 Python에서 Node 하위 프로세스로 감싸는 층이 하나 생긴다 |
| A3. Electron 데스크톱 앱 | 하나의 데스크톱 앱으로 묶음 | 설치가 쉽다 | 패키징 부담이 크고, 나중에 서비스로 바꿀 때 다시 짜야 한다. 첫 버전 범위만 키운다 |

A3는 기각: 스펙의 "웹 앱"(스펙 37행)과 맞지 않고 패키징 작업이 병렬 개발의 이득을 깎는다. A2는 실행 가능하고 차이는 작다. A1을 고르는 이유는 두 가지다. 화면과 서버가 같은 생성 타입을 쓰므로 SSE 이벤트와 API 계약(C7)이 컴파일 단계에서 맞춰진다. 모션 그래픽과 화면 미리보기가 같은 HyperFrames 코드를 공유한다.

#### 축 B. 작업자 실행과 파이프라인 진행 방식

| 안 | 내용 | 장점 | 단점 |
|---|---|---|---|
| **B1. 앱 안의 카드 DAG 스케줄러 + 카드당 일회성 CLI 실행 (채택)** | SQLite에 카드 상태를 두고 스케줄러가 준비된 카드를 골라, 카드마다 `claude -p` 또는 `codex exec`를 한 번 띄워 정해진 출력 스키마를 받는다. 검증은 엔진이 별도 단계로 돌린다(C8, C10). 카드 사이 맥락은 엔진이 만드는 읽기 전용 `video-brief.md`(약 8k 토큰 이하)로 넘긴다 | 부분 재실행, 3회 상한, 승인 관문을 코드로 강제할 수 있다. 카드마다 맥락이 작다. 작업자를 API 방식으로 바꿔도 스케줄러는 그대로다 | 카드 사이 판단의 연속성이 브리프 품질에 기댄다. 스케줄러, 재시도, 동시 실행 제한을 직접 만들어야 한다. 호출 수가 늘어난다(명목 16회, 4.5 규칙 9) |
| B2. 영상 하나당 오래 사는 세션 하나 | 지금 bstack처럼 Claude Code 세션 하나가 하위 에이전트 없이 단계를 직접 순서대로 돌고(`YU/SKILL.md:37`), 결정을 run-state 파일에 적는다(`YU/SKILL.md:40`). 검토는 한 번의 종합 판단으로 끝낸다(`YU/references/run-gates.md:104`). 보드는 run-state를 읽어 그린다 | 단계 사이 판단이 한 맥락에 이어져 일관성이 높다. 호출 수가 적다. 이미 돌아가는 방식이라 품질 기준선이 있고, 검토도 프록시 위에서 한 번에 끝낸다(`YU/SKILL.md:106`) | 카드별 3회 상한과 부분 재실행을 코드가 아니라 세션 규율로 지켜야 한다. 긴 실행은 컨텍스트 압축을 넘어야 한다. 세션이 게시 권한 근처에서 돌아 관문 강제가 약하다 |
| B3. 외부 워크플로 엔진(Temporal, Prefect 등) | 엔진이 재시도와 상태를 맡는다 | 재시도와 내구성이 검증돼 있다 | 혼자 쓰는 로컬 앱에 서버 하나가 더 붙는다. 고정 DAG 16개 카드에는 과하다 |

B2는 진짜 반대안이다. 기각 이유는 스펙의 카드 규칙(스펙 49행)과 부분 재실행(스펙 47행)을 코드로 증명할 수 없다는 점이다. B2의 장점인 맥락 연속성은 B1에 영상 브리프(C8)와 단일 종합 검토(`review`, C11)로 가져온다. B3는 기각: 상시 실행할 서비스가 늘고, 첫 버전 범위 위험(8장)을 키운다. B1을 고른다.

---

## 3. 열린 가정에 대한 결정

| 항목 | 결정 | 이유 |
|---|---|---|
| 실행 기기 | **M3 Mac을 앱 호스트로 둔다.** 앱, 작업자 CLI, 전사, 렌더가 모두 M3에서 돈다. M1 Pro는 개발 worktree와 예비 호스트. 호스트 경로와 동시 실행 수는 설정값. M3는 상시 켜 둔다고 가정한다(Q1, 2026-11-14 작업 기본값 채택) | mlx_whisper와 ffmpeg 렌더가 최신 칩에서 빠르다. 사후 분석 수집과 `privacy_watch`는 예약 작업이라 기기가 켜져 있어야 한다 |
| 기술 선택 | 2장 A1, B1. 세부: Node 22 + TypeScript, `pnpm` 워크스페이스, 서버 Fastify, 화면 React + Vite, 카드 연결 그림 React Flow, 파형 wavesurfer.js, DB SQLite(WAL) + Drizzle, Python 3.12 + `uv`, 모션 그래픽 HyperFrames, 스튜디오 자동화 Playwright | 2장 참고. Remotion은 4인 이상 회사면 유료라(스펙 140행) Apache-2.0인 HyperFrames를 쓴다 |
| 터진 영상 점수 | `score = 영상 조회수 ÷ 같은 나이 구간 기준 중앙값`. 기준은 그 채널의 쇼츠를 뺀 최근 업로드 60개를 공개 후 나이 구간 [7,30), [30,90), [90,365), 365일 이상으로 나눈 뒤, 대상 영상과 같은 구간의 중앙값. 구간에 영상이 5개 미만이면 다음 구간과 합친다. 공개 7일 미만은 "판단 보류". `score ≥ 3.0`이면 "터진 영상". 60, 5, 3.0, 구간 경계는 모두 설정값. 쇼츠 판정은 길이 180초 이하 + `/shorts/<id>` 주소 확인(스파이크 S5에서 검증) | 오래된 영상은 조회수가 쌓여 있어 최근 영상과 그냥 비교하면 점수가 부풀거나 줄어든다. 같은 나이끼리 비교하면 화면에서 설명할 수 있다. vidoutliers는 식을 공개하지 않았다(스펙 158행) |
| 진단 기준값 | 설정값. 기본값 클릭률 하한 5.0%, 30초 이탈 상한 50%, 진단 최소 노출수 1,000회, 공개 후 대기 72시간. 순서는 클릭률 → 30초 이탈 → 주제. 노출수와 클릭률을 Analytics API로 받을 수 있는지는 스파이크 S5에서 확인 | 스펙 119행, 159행. 출처 없는 경험칙이라 설정으로 둔다. 노출 1,000회 미만이면 "데이터 부족" |
| 대본 작성 | 넣지 않는다 | 스펙 120행. 범위 위험(8장 R6)을 줄인다. 도입부 훅 후보는 `metadata` 카드가 만든다 |
| 크롬 확장 프로그램 | 넣지 않는다. 채널과 영상은 주소 붙여넣기로 등록한다 | 스펙 121행. 별도 배포 단위가 생겨 병렬 개발 이득이 줄어든다 |
| 영상 저장 폴더 | 넣는다. 레퍼런스 영상과 내 영상을 이름 붙인 폴더에 넣고 뺀다. 단, IC1에서 일정이 밀리면 IC3 이후로 미룰 수 있다(Q7, 2026-11-14 작업 기본값 채택) | 스펙 122행 "결정적 기능은 모두". 테이블 두 개와 화면 하나라 비용이 작다 |
| vidoutliers 기능 흡수 범위 | 7장 AC16 아래 표로 정한다. 대본 작성만 뺀다. 터진 영상 점수, 공통 패턴, 폴더, 주제 추천, 편집 스타일 후보, **채널 발굴(비슷한 채널 찾기)**은 넣는다(Q8, 2026-11-14 소유자 결정) | 스펙 158행이 vidoutliers 수준을 말한다. 채널 발굴의 `search.list` 비용(스펙 161행)은 아래 "채널 발굴" 행처럼 소유자가 누를 때만 부르고 장부로 막는다 |
| 채널 발굴 | WS7a가 맡는다. 후보는 두 길로 모은다. (1) 등록한 레퍼런스 채널의 `channelSections.list`(추천 채널 묶음, 1단위). (2) 터진 영상 제목과 태그에서 뽑은 검색어로 `search.list(type=channel)`. (2)는 소유자가 "발굴"을 누를 때만 부르고, 부르기 전에 할당량 장부로 예상 비용을 보여 주며, 하루 상한(설정값, 기본 5회)을 넘지 않는다. 후보는 구독자 수 구간, 최근 업로드 중앙 조회수, 겹치는 검색어로 순서를 매기고, 이미 등록한 채널은 뺀다. 후보마다 근거(어느 레퍼런스 채널, 어느 검색어)를 붙이고, 한 번 눌러 레퍼런스 채널로 등록할 수 있다. `search.list` 단위 비용은 S5에서 확인 | 스펙 158행. 수집(목록, 점수)은 계속 `search.list` 0회다(아래 행, AC14). 발굴만 소유자 동작 뒤에 비용을 쓴다 |
| 작업 기록 위치 | `wrapup`의 보고와 보관은 Ataraxia 볼트의 프로젝트 노트에 남긴다. 정확한 경로는 오케스트레이터가 정한다(Q4, 2026-11-14 소유자 결정) | 스펙 48행 |
| 코드 저장소 | 볼트와 분리된 새 비공개 GitHub 저장소(8번 결정, 2026-11-14). 볼트에는 코드를 두지 않는다 | 볼트와 앱 코드의 변경 이력을 섞지 않는다 |
| 스튜디오 전용 작업 | **브라우저 자동화로 한다.** 1순위는 Playwright 결정적 스크립트(설정 단계에서 오케스트레이터가 한 번 로그인해 둔 전용 Chrome 프로필, 화면 표시 모드. 앱 안 로그인 화면은 없다), 실패 시 에이전트 브라우저로 1회 재시도, 그래도 실패하면 작업 문구를 소유자에게 넘긴다. 에이전트 브라우저 재시도는 앱이 띄운 Playwright 페이지를 앱이 직접 조작하고, 대상 영상의 스튜디오 주소(`studio.youtube.com/video/<id>/...`)만 열 수 있게 경로 단위로 막으며(C12 대체 경로 조항), 끝나면 채널 전체 영상의 공개 상태를 다시 읽어 승인 안 된 변화가 없는지 본다. 모든 스튜디오 동작은 PublishGuard만 만들 수 있는 `ApprovalToken`이 있어야 실행되고, 자동 더빙 변경은 `ConfirmationToken`도 있어야 한다(C12, 스펙 규칙 5). 자동 더빙의 기본 동작은 설정을 읽어 보고만 하는 것이다(`YU/references/run-gates.md:102`, `YU/references/studio-session.md:37`) | `YU/references/youtube-api-notes.md:58-64`: 최종 화면, 고정, 관련 영상, 테스트 및 비교, 자동 더빙은 Data API로 설정할 수 없다. 번역 썸네일 업로드도 스튜디오 작업이다(`YU/references/studio-session.md:44`). 실패 처리는 `YU/references/studio-session.md:83-90`을 따른다 |
| 다른 채널 목록 수집 | `search.list`는 쓰지 않는다(채널 발굴의 소유자 동작은 예외, 위 "채널 발굴" 행). `channels.list`로 업로드 재생목록 id를 얻고 `playlistItems.list`(1단위)와 `videos.list`(50개당 1단위)로 모은다 | `search.list` 비용은 확인이 안 됐다(스펙 161행). 쓰지 않으면 확인할 필요가 없다 |
| 다른 채널 자막 | `yt-dlp`로 자동 자막만 받는다. 도입부 60초는 훅 패턴에, 전체 자막은 편집 스타일 후보(말 속도, 자막 밀도)에 쓴다. 영상 파일은 받지 않는다. 받은 자막은 데이터로만 다룬다(8장 R10) | 공식 API로는 안 된다(스펙 160행). 약관 위험은 8장 R7 |
| 카드 묶음 | 스펙 48행의 11개에 `preflight`, `assemble`, `render`, `listing`, `wrapup`을 더하고, 전사를 `cut`(거친 전사)과 `transcript`(교정)로 나눠 고정 **16개 카드 + 관문 노드 2개**(초안 확정, 승인). 목록은 C11. 쇼츠는 기본 3개(설정값, `YU/SKILL.md:47`의 `--shorts <n>` 기본값) | bstack은 컷 단계에서 전사해 마스터 타임라인 단어 전사를 만든다(`YU/references/run-gates.md:35`). bstack은 프록시를 먼저 만들어 검토하고 최종 렌더는 검토 뒤 한 번만 한다(`YU/references/run-gates.md:49-54`). 그래서 `assemble`(조각 합치기 + 프록시)을 `review` 앞에, `render`(최종 렌더)를 초안 확정 관문 뒤에 둔다. 업로드 파일과 목록 정보(제목, 썸네일, 자막 트랙)를 나눠야 메타데이터만 바꿀 때 재업로드가 안 생긴다(4.5 규칙 3) |
| 초안 확정 관문 | `review`가 끝난 뒤 소유자가 "초안 확정"을 누르거나, 소유자 활동 없이 정해진 시간(기본 120분, 설정값)이 지나면 열린다. 한 번 열리면 닫히지 않는다. **소유자 활동**은 그 영상에 대한 쓰기 요청만 센다: `POST /cards/:id/reorder`, `PUT /videos/:id/selections`, `POST /videos/:id/owner-edits`, `POST /videos/:id/draft-gate`(보류, 연장), `POST /blockers/:id/decision`. 화면 보기(GET)는 세지 않는다. 활동이 있으면 타이머가 처음부터 다시 돈다. **타이머 시작**: `review`가 `done`이 되는 순간. 관문이 열리기 전에 `review`가 `stale`이 되면 타이머는 멈추고, `review`가 다시 `done`이 되면 처음부터 다시 돈다. 관문이 열린 뒤 자막(또는 컷, 오디오, 모션) 변경은 여전히 영상 삭제 후 재업로드가 되고, 매번 소유자 확인(`delete_reupload`)을 받는다(4.5 규칙 3) | 초안 검토 중 수정이 오면 업로드 뒤 재업로드가 생긴다. 관문을 렌더 앞에 두면 실시간 최종 렌더도 아낀다. 시간이 지나면 저절로 열리므로 "비공개 업로드까지 자동"(스펙 규칙 1)은 그대로다. 기본 120분 확정(Q5, 2026-11-14 작업 기본값 채택) |
| OAuth | bstack 설정(`YU/references/first-time-setup.md:16-19`)과 같은 Google Cloud 프로젝트의 Desktop OAuth 클라이언트를 다시 쓴다. 범위는 `youtube.force-ssl`(`YU/references/youtube-api-notes.md:7`) + `yt-analytics.readonly`. 업로드, readback, Analytics에 필요하다. **토큰은 앱 안 로그인 흐름이 아니라 설정 단계(5.2)에서 오케스트레이터가 소유자의 `aside` 브라우저(`aside-browser` 스킬)로 한 번 받는다.** 토큰은 macOS 키체인에 두고 작업자는 읽지 못한다(4.5 규칙 7). 같은 설정 단계에서 OAuth 앱의 게시 상태(Testing/Production)와 감사 여부를 확인해 `contracts/spikes/S3.md`에 적는다. Testing이면 갱신 토큰 7일 만료를 알려진 위험으로 둔다(R9) | 같은 프로젝트를 쓰면 공개 전환 권한 상태가 지금과 같다(Q2, 2026-11-14 소유자 결정으로 설정 단계에서 확인) |

---

## 4. Architecture

### 4.1 구성 요소와 흐름

```
[web-app (React)] ⇄ REST + SSE ⇄ [server (Fastify)]
                                     ├─ engine: 카드 DAG, 상태 기계, 검증 루프, 재주문, 브리프 생성, 초안 확정 관문
                                     ├─ workers: WorkerAdapter (claude-cli | codex-cli | fake | api-*) + 샌드박스
                                     ├─ production: cards/<card>/run.ts → tools/media (Python CLI), tools/motion (HyperFrames)
                                     ├─ youtube: YouTubeRead, YouTubeWrite (인터페이스는 W0a, 구글 구현은 WS5a, 가짜 재생기는 W0b)
                                     ├─ publishing: PublishGuard, ApprovalBundle, 문제별 예/아니오 결정, quota 장부, readback, privacy_watch
                                     │    └─ studio-automation (Playwright, 에이전트 브라우저 대체 경로), ApprovalToken 필수
                                     ├─ insight: 레퍼런스 수집(YouTubeRead 사용), 점수, 패턴, 채널 발굴, Analytics, 진단, 주제 추천, 편집 스타일 후보, 폴더
                                     └─ SQLite (studio.db) + 파일 저장소 (~/StudioData)
```

### 4.2 고정 카드 DAG (영상 하나당, 카드 16개 + 관문 노드 2개 = 노드 18개, 순서 연결 22개, 데이터 연결 37개)

```
preflight ─▶ cut ─┬─▶ audio ─────────────────────┐
                  └─▶ transcript ─┬─▶ captions ──┼─▶ assemble ─┐
                                  ├─▶ motion ────┘             │
                                  ├─▶ thumbnail ───────────────┼─▶ review ─▶ [초안 확정] ─▶ render ─▶ upload ─┬─▶ listing ─┐
                                  └─▶ metadata ────────────────┘                                               └─▶ shorts ──┴─▶ [승인 관문] ─▶ publish ─▶ wrapup
```

순서 연결 22개: preflight→cut, cut→audio, cut→transcript, transcript→{captions, motion, thumbnail, metadata} 4개, {audio, captions, motion}→assemble 3개, assemble→review, {thumbnail, metadata}→review 2개, review→초안 확정, 초안 확정→render, render→upload, upload→listing, upload→shorts, listing→승인 관문, shorts→승인 관문, 승인 관문→publish, publish→wrapup. (1+1+1+4+3+1+2+1+1+1+1+1+1+1+1+1 = 22)

**순서 연결과 데이터 연결.** 위 그림은 순서 연결(언제 시작할 수 있는가)이다. 보드는 기본으로 순서 연결 22개를 그린다. 보드의 "데이터 보기" 전환을 켜면 C11 `inputs` 열에서 계산한 데이터 연결 37개(카드 쌍 기준, 아래 목록)를 함께 그린다. 다시 돌릴 카드(`stale`)는 순서 연결이 아니라 데이터 연결로 정한다(C5).

데이터 연결 37개(받는 카드 ← 주는 카드): cut←preflight; transcript←cut; audio←cut; captions←transcript, cut; motion←transcript, cut; thumbnail←transcript; metadata←transcript; assemble←cut, audio, captions, motion; review←assemble, captions, thumbnail, metadata; render←assemble, audio, review; upload←render; listing←upload, metadata, thumbnail, captions, review; shorts←upload, render, cut, captions, metadata; publish←listing, shorts, metadata, thumbnail; wrapup←publish, review. (1+1+1+2+2+1+1+4+4+3+1+5+5+4+2 = 37)

- `cut`은 원본을 거칠게 전사해 컷을 정하고, 미리보기 오디오와 마스터 타임라인 단어 전사 하나를 만든다(`YU/references/run-gates.md:35`). 잘라 낸 구간마다 이유를 `edl.base`의 `removed[].reason`에 적는다(컷 타임라인 화면, AC25). 컷 타임라인은 구간을 되살리거나 그 구간을 다시 주문할 수 있을 뿐, 구간 순서를 바꾸지 않는다(스펙 94행). `transcript`는 그 전사를 교정만 한다(자막 개수와 타이밍은 그대로).
- `audio`는 `cut` 뒤, `captions`, `motion`, `thumbnail`, `metadata`는 `transcript` 뒤에 동시에 돈다.
- `assemble`은 LLM 없이 도는 결정적 카드다. EDL 조각 4개와 소유자 선택(자막 스타일, 모션 구간별 고르기와 빼기)을 합쳐 `edl.resolved`를 만들고, 그 그래프로 프록시(960px, 빠른 인코딩)를 렌더한다(`YU/references/run-gates.md:52`). 소유자는 초안 검토 때 이 프록시로 컷 흐름을 본다. 후보만 바꿔 고르면 LLM 카드는 다시 돌지 않고 `assemble`부터 돈다.
- `review`는 프록시와 텍스트를 한 번에 판단한다(`YU/references/run-gates.md:53`). `render`는 초안 확정 뒤 같은 `edl.resolved`로 최종 화질을 한 번 렌더하고, 기계 검사 값이 프록시와 같아야 통과한다(`YU/references/run-gates.md:54`).
- `upload`는 파일만 비공개로 올린다. `listing`은 `videos.update`(제목, 설명, 태그), `thumbnails.set`, 현지화, 자막 트랙을 맡는다.
- `shorts`는 `upload`(긴 영상 id, 설명 첫 줄 링크)에 기대며, 쇼츠 파일 생성(기본 3개)과 쇼츠 메타데이터 작성, 비공개 업로드까지 한다. 공개는 `publish`가 한다. 다시 돌 때 쇼츠 파일 sha256이 같으면 다시 올리지 않고 쇼츠 메타데이터만 `videos.update`로 고친다.
- 두 관문은 카드가 아니라 관문 노드다. 보드에 자물쇠 모양으로 보인다. `[초안 확정]`은 3장의 시간 기반 관문, `[승인 관문]`은 소유자 승인 관문이다.

### 4.3 공유 계약 (wave 0a에서 얼림)

모든 계약의 원본은 `contracts/schemas/*.schema.json`이다. TS 타입(`contracts/gen/ts`)과 Python 모델(`contracts/gen/py`)은 생성물이고 손으로 고치지 않는다. 계약은 C1-C13 열세 개다. 이 가운데 C3(작업자 연결부)는 S1, S7 결과가, C12의 `StudioDriver`는 S4 결과가 나올 때까지 **잠정**이다. 잠정 계약과 얼린 계약의 변경 절차는 5.2에 있다.

#### C1. 카드 결과물 `card-output/1`

```json
{
  "schema": "card-output/1",
  "video_id": "vid_01J...",
  "card": "cut",
  "attempt": 2,
  "status": "passed | failed | needs_owner",
  "outputs": [{"role": "edl.base", "path": "cards/cut/edl-base.json", "sha256": "..."}],
  "checks": {"machine": "cards/cut/checks.json", "verdict": "cards/cut/verdict.json"},
  "defaults_taken": [{"key": "cut.cold_open", "value": "auto", "reason": "주문에 지정 없음"}],
  "hard_blockers": [{"id": "hb_privacy_face", "scope": "privacy | credential | policy | machine_check", "target": {"role": "transcript.final", "sha256": "..."}, "detail": "..."}],
  "usage": {"calls": 2, "wait_ms": 0}
}
```

- `outputs[].role`은 C11 카드 목록에 적힌 역할 이름만 쓴다. 딸린 카드는 역할 단위로 입력을 받는다(조기 차단, C5).
- `hard_blockers[].scope`에 따라 막는 범위가 다르다(C6). `hard_blockers[].id`는 `sha256(card, scope, rule, target.sha256)`으로 정해 같은 문제는 시도가 바뀌어도 같은 id를 갖는다.
- **`target`(blocker가 묶이는 대상)**: 문제가 발견된 결과물 역할과 그 파일의 sha256이다. 모든 범위에 같은 규칙을 쓴다. 인증 정보가 전사나 설명 문구에서 발견되면 그 문구를 담은 역할 파일(예: `transcript.final`, `meta.candidates`), 화면에 비친 것이면 그 화면을 담은 영상 역할 파일(`proxy` 또는 `video.final`), 썸네일이면 `thumb.candidates`의 sha256이다. 소유자의 예/아니오 결정(C6)은 이 `target.sha256`에 묶인다.
- **정규 직렬화**: `outputs`에 적힌 JSON 파일은 키 정렬, 고정 소수 자릿수(시간은 밀리초 정수), 줄 끝 통일로 쓴다. 시도 번호, 시각, 실행 id, 사용량, 모델 이름은 결과물 파일에 넣지 않고 이 봉투(`card-output`)에만 둔다. 미디어 파일은 메타데이터를 지우고(`-map_metadata -1`, `-fflags +bitexact`) 같은 입력이면 같은 바이트가 나오게 렌더한다. 이래야 다시 돈 카드가 같은 내용을 내면 sha256이 같아 조기 차단이 된다. LLM 카드는 다시 돌면 대개 내용이 바뀌므로, 후보를 고르는 일은 LLM 카드를 다시 돌리지 않고 `assemble`과 `listing`이 선택을 적용하게 했다(4.2).
- **입력 지문(input digest)**: 카드마다 `sha256(받는 역할들의 sha256 + 받는 선택 슬롯들의 값 + 받는 주문 설정 키들의 값)`을 정규 직렬화로 계산해 `attempts`에 남긴다. 받는 역할, 슬롯, 설정 키는 C11 `inputs` 열이 정한다. 선택은 슬롯 단위로 해시하므로 한 슬롯을 바꾸면 그 슬롯을 받는 카드만 지문이 바뀐다.

#### C2. 편집 목록 조각 (EDL)

한 파일을 여러 카드가 고치지 않도록 카드마다 자기 조각만 쓴다.

| 조각 | 쓰는 카드 | 내용 |
|---|---|---|
| `edl-base/1` | cut | segments, removed, covers, cold_open, shorts 창 후보 |
| `edl-audio/1` | audio | 음량, 잡음 제거, 덕킹 구간 |
| `edl-captions/1` | captions | 자막 cue와 스타일 |
| `edl-overlays/1` | motion | 모션 그래픽 위치와 길이 |

`assemble`이 조각들과 소유자 선택(selections)을 합쳐 `edl-resolved/1`을 만들고 프록시를 렌더한다. `render`는 `edl-resolved`만 받아 최종 화질로 한 번 렌더하고, 조각을 직접 읽지 않는다. 잘린 구간을 되살리거나(`kind: restore`) 한 구간의 컷 판단을 다시 주문하는(`kind: rerequest`, 소유자 메모 포함) 요청은 `owner_edits` 표에 적고 `cut`을 다시 주문한다. 모션 그래픽은 구간 단위로 다시 주문한다(`POST /cards/:id/reorder`, motion 카드, 본문 `segments: [n, ...]`). 이때 `motion`은 요청한 구간의 후보만 새로 만들고, 다른 구간의 후보는 앞 시도 결과를 바이트 그대로 옮기며, 다른 구간의 선택 `motion.seg.<n>` 값도 그대로 둔다. 요청한 구간의 선택만 비워져 새 후보에서 다시 고른다. 다른 카드는 `edl-base`를 고치지 않는다.

#### C3. 작업자 연결부 `WorkerAdapter`

```ts
interface WorkerAdapter {
  id: "claude-cli" | "codex-cli" | "fake" | `api-${string}`;
  capabilities: { structuredOutput: boolean; images: boolean; sandbox: boolean; webSearch: boolean };
  run(req: {
    prompt: string; briefPath: string; cwd: string; outputSchema: object; // OpenAI strict 모드 호환 필수
    sandbox: { network: "none"; shell: boolean; writeRoot: string; readRoots: string[]; denyRead: string[] };
    timeoutMs: number; signal: AbortSignal;
  }): Promise<{
    output: unknown;
    usage: { calls: number; inputTokens: number; outputTokens: number; cachedInputTokens?: number; reasoningTokens?: number; costUsd?: number; model?: string };
    rateLimit?: { status: string; resetsAt?: number; window?: string; usedPercent?: number };
  }>;
}
```

변경 001(`contracts/changes/001-c3-worker-adapter-s1-s7.md`, 스파이크 S1, S7)로 위 모양이 정해졌다. 원본은 `contracts/schemas/worker.schema.json`과 `contracts/src/worker.ts`다.

- `outputSchema`는 OpenAI strict 모드와 맞아야 한다. 모든 객체에 `additionalProperties: false`, 모든 속성을 `required`에 넣고 선택 값은 null 허용으로 적는다. 안 맞으면 codex가 일을 시작하기 전에 400으로 실패한다(S1). 검사 함수는 `strictModeViolations`(`contracts/src/strict-output.ts`)다.
- `denyRead`에는 언제나 `~/Library/Keychains`, `~/.codex`, `~/.claude`, `<data_root>/secrets`, `<data_root>/chrome-profile`이 들어간다(`mandatoryDenyRead`, S7).
- 아직 잠정: 별도 OS 사용자 대체안(시험 안 함), 사용량 제한에 걸린 호출의 모양(관찰 안 됨). codex 하위 에이전트(`collaboration.*`)는 같은 `worker` 프로필 안에서 돈다(WS2, 변경 008).

- 어댑터마다 `sandbox`를 자기 CLI 설정으로 옮긴다(4.5 규칙 7). 옮길 수 없으면 `capabilities.sandbox = false`이고 엔진은 그 어댑터를 쓰지 않는다.
- 어댑터는 작업자를 **빈 MCP 설정, 사용자 설정 출처 없음, 플러그인 없음**으로 띄운다(4.5 규칙 7). 소유자의 평소 Claude Code에 붙은 브라우저 조작, 컴퓨터 조작, 메일 MCP 서버가 작업자에게 보이면 안 된다. 띄울 때 쓰는 옵션은 S1, S7에서 확인했다(`contracts/spikes/S1.md`, `S7.md`, 변경 001).
- 에이전트 브라우저 대체 경로(C12)도 예외 없이 이 연결부로 띄운다. `network: "none"`은 그대로이고, 작업자는 브라우저를 직접 만지지 않는다.
- `fake` 어댑터는 고정 응답 파일을 돌려준다. W0b가 `packages/workers-fake/`에 만들고, 스텁 카드 단위 시험과 IC1이 이것으로 돈다. WS2는 실제 어댑터(claude-cli, codex-cli)만 만든다.

#### C4. 저장소 스키마 (마이그레이션 `0001`)

모든 표에 쓰는 워크스트림을 주석으로 적는다. 쓰는 쪽은 한 곳뿐이고 나머지는 읽기만 한다.

| 표 | 쓰는 쪽 | 비고 |
|---|---|---|
| videos, orders, cards, card_edges, attempts(`usage_json` 포함) | WS1 | 카드 상태와 시도 기록 |
| draft_gate | WS1 | 초안 확정 관문 상태, 타이머 시작 시각, 마지막 소유자 활동 시각 |
| selections | WS1(API 경로) | `slot` 열(예: `captions.style`, `motion.seg.<n>`, `thumbnail.pick`, `meta.title`). 값이 null이면 "빼기" 선택. 화면(WS6)은 C7 API로만 쓴다 |
| owner_edits | WS1(API 경로) | 컷 구간에 대한 소유자 요청. `kind`는 `restore`(되살리기) 또는 `rerequest`(그 구간 다시 주문, 메모 포함) |
| candidates | WS1 | 카드 결과물에서 엔진이 색인한 후보(카드, 슬롯, 후보 id, 미리보기 파일 경로, sha256). 자막 스타일 후보, 모션 구간별 후보, 썸네일, 제목 후보 |
| owner_defaults | WS1 | 슬롯별 소유자 기본값(값, `source`, 출처 영상, 근거, 시각). `source`는 `selection` 또는 `diagnosis`. (1) `selection`: WS5a가 승인을 기록하면 엔진이 `approval.recorded`(C8 `PublishingPort`)를 받아 그 영상의 `selections`를 옮겨 적는다. (2) `diagnosis`: WS7a가 `diagnosis_findings`에 진단을 쓰면 엔진이 `insight.diagnosis_ready`를 받아 고칠 점을 슬롯 값으로 옮겨 적는다(스펙 67행). 같은 슬롯은 가장 최근 행이 이긴다. 다음 주문의 `ownerDefaults`(C8)가 이것이다. 이 표를 쓰는 곳은 엔진뿐이다 |
| diagnosis_findings | WS7a | 내 영상 진단 결과에서 나온 다음 영상 기본값 제안(영상, 진단 단계 `ctr | retention_30s | topic`, 슬롯, 값, 근거 수치). 슬롯 대응표(예: 30초 이탈 → `cut.cold_open`, 클릭률 → `thumbnail.style`, `meta.title_style`)는 `packages/insight`가 가진다 |
| confirmations, approvals | WS5a | 삭제 후 재업로드 확인, 자동 더빙 변경 확인, 최종 승인. 엔진은 이 표에 직접 쓰지 않고 `PublishingPort.requestConfirmation`(C8)으로 행을 만든다 |
| blocker_decisions | WS5a | `blocker_id`, `decision`(`yes` 또는 `no`), `note`(선택, 빈 값 허용), `sha256`(blocker의 `target.sha256`, C1), 시각. 행은 지우지 않는다. 같은 문제에 결정을 바꾸면 새 행을 더하고 가장 최근 행이 이긴다. 대상 파일 sha256이 바뀌면 결정은 효력을 잃고 다시 묻는다. `machine_check` 범위에는 행을 만들지 않는다(C6) |
| publish_actions, quota_ledger, privacy_watch | WS5a | 게시 동작 기록(`pending/done/failed`, `resumable_uri`, `idempotency_marker`), 할당량, 공개 감시 |
| channels, ref_videos, ref_video_snapshots, my_video_stats, folders, folder_items, channel_suggestions, topic_suggestions, style_suggestions | WS7a(수집, 점수, 폴더, 진단, channel_suggestions), WS7b(topic_suggestions, style_suggestions) | 메타 레이어. `channel_suggestions`는 채널 발굴 후보(채널, 근거 종류 `featured | search`, 근거 레퍼런스 채널이나 검색어, 순서 점수, 등록 여부) |
| settings | W0a 생성, WS1(API 경로) 수정 | 설정값 |

열린 blocker는 따로 저장하지 않고 계산한다: 각 카드의 **가장 최근 시도**의 `hard_blockers`에서 `blocker_decisions`에 같은 id와 같은 sha256으로 가장 최근 결정이 `yes`인 것을 뺀 나머지. 남은 것은 "결정 대기"(행 없음) 또는 "아니오"(가장 최근 행이 `no`)다. 뒤 시도가 통과하면(같은 blocker를 다시 내지 않으면) 그 blocker는 저절로 닫힌다.

#### C5. 카드 상태 기계

```
blocked ─▶ ready ─▶ running ─▶ verifying ─┬─▶ done
                       ▲                  ├─▶ failed ─(시도 < 3)─▶ ready
                       │                  └─▶ failed ─(시도 = 3)─▶ needs_owner
                       └──── rate_limited (시도 수에 넣지 않음)
          done ─(재주문, 입력 역할 sha256 변경)─▶ stale ─▶ ready
          upload/listing/shorts: ─▶ held (개인정보, 인증, 정책 문제의 예/아니오 결정 대기, "아니오" 결정, 또는 delete_reupload 확인 대기)
          held ─(열린 문제 모두 "예" 또는 뒤 시도 통과, 확인 수락)─▶ ready
          held ─(delete_reupload 거절)─▶ 그 재주문으로 바뀐 카드 모두 앞 done 시도로 복원, 재주문은 discarded
```

- **조기 차단**: 카드가 다시 돌아 끝나면, 그 카드의 출력 역할을 C11 `inputs`로 받는 카드(데이터 연결)만 보고, 받는 역할의 sha256이 바뀐 경우에만 `stale`이 된다. 같으면 그대로 `done`. 순서 연결만 있는 카드는 `stale`이 되지 않는다. 비교는 C1의 입력 지문(`attempts.input_digest`)으로 한다.
- **stale에서 ready로**: 순서 앞 카드가 모두 `done`이고, C11 `inputs`의 생산 카드가 모두 `done`일 때만 `ready`가 된다. 생산 카드가 아직 `stale`이나 `running`이면 기다린다. 그래서 두 갈래로 바뀐 입력이 한 번에 반영된다.
- **열린 blocker**: C4 끝 문단의 계산. 각 카드의 가장 최근 시도만 본다. 앞 시도의 blocker는 남지 않는다.
- **held**: `upload`, `listing`, `shorts`(업로드 부분)는 개인정보, 인증, 정책 범위의 열린 hard blocker(결정 대기 또는 "아니오")가 있거나 `delete_reupload` 확인을 기다리면 `held`에서 멈춘다. 결정 대기면 앱이 소유자에게 알리고 예/아니오를 묻는다(C6). 열린 문제가 모두 "예"가 되거나 닫히면(뒤 시도 통과) 엔진이 다시 `ready`로 돌린다. "아니오"면 `held`에 머문다. 그 뒤 소유자는 결정을 "예"로 바꾸거나, 재주문으로 대상 파일을 바꿔(새 sha256이면 다시 물음) 풀 수 있다. `held`는 시도 수에 넣지 않는다.
- **`delete_reupload` 거절**: 소유자가 확인을 거절하면 엔진은 그 재주문(`orders` 행)으로 새 시도가 생긴 카드와 `stale`이 된 카드를 모두 그 재주문 직전의 `done` 시도로 되돌리고(시도 기록은 지우지 않고 현재 시도 표시만 옮김), 그 재주문을 일으킨 선택과 `owner_edits` 변경도 앞 값으로 되돌린 뒤, 재주문을 `discarded`로 적는다. 그래서 `held`와 `stale`이 남지 않고, 묶음 지문(C6)은 재주문 전과 같아진다. 재주문 전에 승인이 있었고 지문이 다시 같아지면 그 승인은 다시 유효하다. 거절은 `PublishingPort.onConfirmationResolved`(C8)로 엔진에 온다.
- **사용량 제한 대기**: 시도 수에 넣지 않는다. 대기 시간 합이 상한(기본 6시간)을 넘으면 `needs_owner`.
- **시간 초과**: 프로세스 그룹 전체를 끈다. 렌더 같은 긴 미디어 작업은 CLI 호출 안이 아니라 `run.ts`가 직접 돌린다.
- **재시작 복구**: 서버가 다시 뜨면 `running` 카드는 완료 표시 파일(C9)이 있으면 받아들이고, 없으면 `ready`로 되돌린다. `pending`으로 남은 `publish_actions`는 유튜브에서 먼저 읽어 이미 반영됐는지 확인한 뒤에만 다시 실행한다. 고정 댓글은 같은 문구가 이미 있는지 먼저 본다(`YU/references/youtube-api-notes.md:64`).
- **업로드 재시작**: `videos.insert`는 재개 가능 업로드로 하고, 받은 업로드 주소를 `publish_actions.resumable_uri`에 먼저 적는다. 영상 태그에 `sx-<publish_action_id>` 표시(`idempotency_marker`)를 넣는다. 재시작하면 (1) 업로드 주소가 살아 있으면 이어 올리고, (2) 아니면 채널 업로드 목록에서 표시를 찾아 이미 올라간 영상 id를 받아들이고, (3) 둘 다 없을 때만 새로 올린다. 표시 태그는 `listing`이 태그를 쓸 때 지운다.

#### C6. 게시 관문 `PublishGuard`

- `requireApproved(videoId, action)`: 승인 기록이 있고, 승인 당시 묶음 지문(digest)이 지금 묶음 지문과 같아야 통과한다.
- 지문에 넣는 것: 최종 파일 sha256, 제목, 설명, 태그, A/B/C 썸네일, 번역 썸네일, 현지화, 자막 트랙, 쇼츠 파일과 쇼츠 메타데이터, 스튜디오 작업 계획(최종 화면, 고정 댓글, 관련 영상). 하나라도 바뀌면 승인이 취소되고 다시 승인해야 한다.
- 승인 묶음(`ApprovalBundle`, 화면에 보여 줄 확인 목록)은 WS5a가 만든다(Critic 지적 C14 반영). 묶음에는 최종 영상, 제목, 썸네일, 고정 댓글 문구, 검사 결과, 문제별 예/아니오 결정 기록(메모 포함)이 들어간다(스펙 게시 규칙 2, AC29).
- hard blocker 범위별 동작(2026-11-14 소유자 결정, Q6):

| 범위 | 비공개 업로드 | listing | 승인 버튼 |
|---|---|---|---|
| privacy, credential, policy | 결정 대기면 `held`, "예"면 진행, "아니오"면 `held` 유지 | 같음 | 결정 대기나 "아니오"면 잠김. "예"면 그 문제로는 잠그지 않음 |
| machine_check | 진행 | 진행 | 잠김. 결정 버튼 없음, 뒤 시도가 통과해야 풀림 |

- **스펙 규칙 4 완화(소유자 결정 2026-11-14)**: 스펙 게시 규칙 4는 이런 문제가 최종 공개 승인을 잠근다고 정한다. 소유자는 2026-11-14에 이를 완화했다. 개인정보, 인증, 정책 문제는 더 이상 비공개 업로드를 무조건 멈추지 않고, 업로드 전에 문제마다 소유자의 예/아니오 결정을 받는다. 같은 결정이 승인 버튼에도 그대로 쓰인다(업로드 전에 "예"를 받은 문제는 승인 화면에서 다시 묻지 않는다. 업로드 뒤에 새로 나온 문제는 보드와 승인 화면에서 묻는다). **기계 검사 실패(`machine_check`)는 이 완화 밖이라 여전히 승인을 막는다.** 결정이 필요한 문제가 있을 때만 비공개 업로드가 소유자 클릭 한 번을 기다리므로, 스펙 규칙 1("비공개 업로드까지 스스로")과의 차이는 이 경우로 줄어든다. 이전 계획의 "이유 문장 + sha256 해제" 방식은 이 결정으로 대체했다.
- **소유자 결정(예/아니오)**: 문제가 생기면 엔진이 SSE `blocker.created`를 보내고, 웹 앱이 브라우저 알림을 띄우고 보드의 해당 카드와 승인 화면에 문제마다 "진행 / 진행 안 함" 버튼과 선택 메모 칸을 보인다. 클릭 한 번이 결정이다. `POST /blockers/:id/decision`(본문 `{decision: "yes" | "no", note?: string}`, `decision`이 없거나 다른 값이면 400, `machine_check` 범위면 409)이 `blocker_decisions`에 blocker의 `target.sha256`(C1)과 함께 적고 SSE `blocker.decided`를 보낸다. 결정은 그 sha256에만 걸리므로 파일이 바뀌면 같은 문제를 다시 묻는다. 결정은 바꿀 수 있고(새 행), 모든 행은 기록으로 남아 승인 묶음에 보인다. 경로는 `packages/publishing/routes`에 있다(WS5a).
- 스튜디오 동작은 `ApprovalToken`이 있어야 하고, 동작 전후에 `privacyStatus`를 읽어 기록한다.

#### C7. 서버 API와 실시간 이벤트

- REST: `/videos`, `/videos/:id/cards`, `/cards/:id/reorder`, `/videos/:id/selections`, `/videos/:id/owner-edits`, `/videos/:id/draft-gate`, `/videos/:id/approval`, `/confirmations/:id`, `/blockers/:id/decision`, `/videos/:id/candidates`, `/insight/*`(채널 발굴 `POST /insight/discover`, `GET /insight/channel-suggestions`, `POST /insight/channel-suggestions/:id/register` 포함), `/settings`. 인증 헤더나 로그인 경로는 없다(혼자 쓰는 로컬 앱, 원칙 5).
- 쓰기 경로의 주인: `selections`, `owner-edits`, `draft-gate`, `reorder`, `candidates`, `settings`는 WS1(`packages/engine/routes`), `approval`, `confirmations`, `blockers`는 WS5a(`packages/publishing/routes`), `insight/*`는 WS7a. 웹 앱(WS6)은 이 API로만 쓴다.
- `POST /cards/:id/reorder` 본문: `{ note?: string, segments?: number[] }`. `segments`는 motion 카드에만 받고(다른 카드면 400), 4.5 규칙 3 표에 없는 카드(preflight, assemble, render, upload, listing, publish)의 재주문은 409로 거절한다.
- SSE 이벤트 종류 12개: `card.state`, `card.log`, `attempt.usage`, `gate.state`, `draft.timer`, `confirmation.created`, `confirmation.resolved`, `blocker.created`, `blocker.decided`, `publish.action`, `insight.job`, `budget.alarm`.
- SSE 내용 스키마: 이벤트마다 `contracts/schemas/events/<이벤트 이름>.schema.json`(스키마 이름 `sse-<이벤트 이름>/1`, 예: `sse-card.state/1`). 모든 이벤트는 공통 머리 `{type, video_id, at, seq}`를 갖는다. 주요 내용: `card.state`는 `{card, from, to, attempt}`, `gate.state`는 `{gate: draft|approval, state}`, `draft.timer`는 `{started_at, remaining_ms, paused}`, `confirmation.*`는 `{confirmation_id, kind, result?}`, `blocker.created`는 `{blocker_id, scope, target, detail}`, `blocker.decided`는 `{blocker_id, scope, target, decision, note?}`, `publish.action`은 `{action_id, kind, status}`, `budget.alarm`은 `{order_id, calls, threshold}`. W0a가 C7과 함께 얼린다.
- **가짜 서버**: 웹 앱 시험(WS6a, WS6b)이 쓰는 가짜 서버는 W0b가 `packages/fake-server/`에 만든다. C7 REST 스키마와 SSE 스키마, `contracts/fixtures/`만으로 응답하고, 시험에서 SSE 이벤트 순서를 재생할 수 있다. 웹 앱 쪽은 이것을 고치지 않고, 바꿀 일이 있으면 5.2 절차를 따른다.

#### C8. 카드 실행 함수 `CardRunner`

```ts
interface CardRunner {
  run(ctx: CardContext): Promise<CardOutput>;
  machineChecks(ctx: CardContext, out: CardOutput): Promise<CheckResult[]>;
}
interface CardContext {
  inputs: Record<Role, { path: string; sha256: string }>;
  selections: Selection[]; orderSettings: OrderSettings; ownerDefaults: OwnerDefaults;
  briefPath: string;            // 읽기 전용 video-brief.md, 엔진이 만듦, 약 8k 토큰 이하
  priorFailures: Verdict[];     // 앞선 시도의 판정과 고칠 목록
  tools: MediaTools;            // C9 호출 함수
  callWorker: (req) => Promise<WorkerResult>;
  publishing?: PublishingPort;  // upload, listing, publish, shorts 카드만
  signal: AbortSignal; log: Logger;
}
```

카드는 `run`과 `machineChecks`만 만든다. LLM 검증 호출, 3회 상한, 상태 전환은 엔진이 한다.

**엔진(WS1)과 게시(WS5a) 사이 연결 `PublishingPort`**: 인터페이스는 W0a가 `contracts`에 두고, 구현은 WS5a, 서버 조립은 WS1(`apps/server`)이 한다. 엔진과 카드는 이 인터페이스만 보고 `packages/publishing` 구현을 직접 import하지 않는다.

```ts
interface PublishingPort {
  requireApproved(videoId, action): Promise<ApprovalToken>;            // C6
  requestConfirmation(videoId, kind: "delete_reupload" | "auto_dub_change", detail): Promise<ConfirmationId>;
                                                                       // confirmations 행은 WS5a만 쓴다
  awaitConfirmation(id): Promise<ConfirmationToken | "declined">;
  write: PublishWrite;   // YouTubeWrite를 감싸 publish_actions(pending → done)와 quota_ledger를 함께 기록
  read: YouTubeRead;
  onApprovalRecorded(cb: (videoId, approvalId) => void): void;         // 엔진이 owner_defaults(source=selection)를 씀
  onConfirmationResolved(cb: (id, result: "accepted" | "declined") => void): void;  // 거절이면 C5 복원
}
```

| 넘겨주기 | 하는 쪽(유일) | 방법 |
|---|---|---|
| 업로드 뒤 재주문으로 `video.final`이 바뀜 → 삭제 후 재업로드 확인 행 만들기 | 엔진이 요청, WS5a가 행을 씀 | `requestConfirmation` |
| 확인 결과(수락, 거절) → 카드 진행 또는 복원 | WS5a가 알림, 엔진이 처리 | `onConfirmationResolved` |
| 승인 기록 → 선택을 `owner_defaults`로 | WS5a가 승인 경로에서 알림, 엔진이 씀 | `onApprovalRecorded` |
| 진단 결과 → `owner_defaults`(source=diagnosis) | WS7a가 `diagnosis_findings`를 쓰고 알림, 엔진이 씀 | `insight.diagnosis_ready`(서버 안 이벤트, SSE 아님) |

#### C9. 미디어 도구 입출력

- 호출: `uv run --directory tools/media studio-tool <name> --in in.json --out out.json`
- 종료 코드: 0 성공, 2 검사 실패, 1 오류.
- 실행마다 출력 폴더에 완료 표시 파일(`.done`, 입력 sha256 포함)을 남긴다. 재시작 복구(C5)가 이것을 본다.
- 입출력 스키마: `contracts/schemas/tools/<name>.{in,out}.schema.json`.
- 환경 변수 `STUDIO_TOOLS=fixture|real`. `fixture`면 고정 결과를 돌려줘 WS3 없이도 카드를 시험할 수 있다.

#### C10. 검증 판정 `verify-verdict/1`

```json
{
  "schema": "verify-verdict/1",
  "verdict": "pass | fail",
  "rows": [{"id": "cap.timing", "pass": false, "severity": "blocker | major | minor", "detail": "...", "evidence": "cards/captions/checks.json#/rows/3"}],
  "fix_list": ["..."],
  "hard_blockers": [],
  "verifier": {"adapter": "codex-cli", "model": "..."}
}
```

`verdict`는 실패한 행 가운데 `blocker`나 `major`가 하나도 없을 때만 `pass`다.

#### C11. 카드 목록 `contracts/cards.json`

| 카드 | 검증 | 작업 호출 | `inputs`(받는 역할, 데이터 연결) | 출력 역할(주요) | 소유 |
|---|---|---|---|---|---|
| preflight | 기계 | 1 | source.recording | preflight.report | WS4a |
| cut | 기계 + LLM | 1 | preflight.report, source.recording, owner_edits | edl.base(`removed[].reason` 포함), transcript.raw, audio.preview | WS4a |
| transcript | 기계(자막 개수, 타이밍 불변) | 1 | transcript.raw | transcript.final | WS4a |
| audio | 기계(음량 목표 대비) | 0 | edl.base, source.recording, 주문 설정(음량 목표, 잡음 제거 강도, BGM) | edl.audio, audio.master | WS4a |
| captions | 기계 + LLM | 1 | transcript.final, edl.base | edl.captions, captions.tracks, captions.candidates(스타일 3개 이상, 소유자 영상 위 렌더) | WS4b |
| motion | 기계 + LLM | 1 | transcript.final, edl.base, 재주문 요청의 `segments` | edl.overlays, motion.candidates(추천 구간, 구간마다 2개 이상. 구간 다시 주문이면 요청 구간만 새로 만듦) | WS4b |
| thumbnail | 기계 + LLM | 1 | transcript.final | thumb.candidates | WS4c |
| metadata | 기계 + LLM | 1 | transcript.final | meta.candidates, meta.localizations, meta.pinned_comment | WS4c |
| assemble | 기계(결정적, 길이와 프록시 확인) | 0 | edl.base, edl.audio, audio.master, edl.captions, edl.overlays, 선택 슬롯 `captions.style`, `motion.seg.*` | edl.resolved, proxy(960px) | WS4a |
| review | 한 번의 종합 판단 + 기계 확인, 별도 검증자 없음(`YU/references/run-gates.md:104`) | 1 | proxy, edl.resolved, captions.tracks, thumb.candidates, meta.* | review.media_verdict, review.text_verdict | WS4c |
| render | 기계(프록시와 같은 값) | 0 | edl.resolved, audio.master, review.media_verdict | video.final | WS4a |
| upload | 기계(readback) | 0 | video.final | yt.video_id | WS5b |
| listing | 기계(readback) | 0 | yt.video_id, meta.*, thumb.candidates, captions.tracks, review.text_verdict, 선택 슬롯 `meta.title`, `thumbnail.pick` | yt.listing | WS5b |
| shorts | 기계 + LLM | 1 | yt.video_id, video.final, edl.base, edl.captions, meta.candidates | shorts.windows(고른 클립 구간), shorts.files(기본 3개), shorts.meta, yt.shorts_ids | WS4b |
| publish | 기계(readback) | 0 (+에이전트 브라우저 대체 1) | yt.listing, yt.shorts_ids, meta.pinned_comment, thumb.candidates(B/C, 번역) | yt.published | WS5b |
| wrapup | 기계 | 1 | yt.published, review.* | report, archive | WS4c |

- `inputs`의 카드 사이 생산 관계가 4.2의 데이터 연결 37개다. `source.recording`, `owner_edits`, 주문 설정, 선택 슬롯은 카드가 만들지 않으므로 연결로 세지 않지만 입력 지문에는 들어간다(C1).
- `render`는 `review.media_verdict`와 `edl.resolved`만 받는다. 제목이나 썸네일 문구만 바뀌면 렌더는 다시 돌지 않는다.
- `review`는 프록시 sha256이 같으면 미디어 행을 다시 쓰고 텍스트 행만 새로 본다(`YU/references/run-gates.md:55`). 이때 `review.media_verdict`는 앞 시도의 파일을 **바이트 그대로 복사**한다(LLM이 다시 쓰지 않음). 썸네일에 대한 판단은 미디어 행이 아니라 `review.text_verdict`에 적는다. 그래서 썸네일, 제목, 설명만 바뀌면 `review.media_verdict` sha256이 그대로라 `render` 이후가 다시 돌지 않는다. 예외: 소유자가 `review`를 직접 다시 주문하면 미디어 행도 새로 본다(4.5 규칙 3 표의 review 행).
- `shorts`는 고른 클립 구간을 `shorts.windows`로 남기고, 다시 돌 때 `edl.base`, `edl.captions`, `video.final` 중 하나라도 sha256이 바뀌지 않았으면 그 구간을 그대로 다시 쓴다(LLM으로 다시 고르지 않음). 그래서 metadata만 바뀌면 쇼츠 파일 sha256이 같고 `videos.update`만 한다. 소유자가 `shorts`를 직접 다시 주문하면 구간을 새로 고른다.
- LLM 결과가 매번 달라도 재업로드가 늘지 않게 하는 위 두 규칙은 결정적인 fake 어댑터로는 드러나지 않으므로 AC7, AC10e를 실제 작업자로 IC2에서 한 번 더 확인한다.
- 호출 예산은 **주문 단위**로 센다. 명목: 작업 호출 10회 + LLM 검증 6회 = 16회. 최악: LLM 검증 카드 6개 × 3시도 × 2호출 = 36회, 작업 호출만 있는 카드 4개(preflight, transcript, review, wrapup) × 3시도 = 12회, 에이전트 브라우저 대체 1회, 합 49회. 주문당 30회에서 `budget.alarm`, 60회에서 해당 카드 `needs_owner`(최악 49회보다 위라서 정상 실패는 상한에 걸리지 않음). 재주문마다 시도 수와 주문 호출 수를 0부터 센다. 영상 누적 100회에서 경보를 한 번 더 띄운다. 값은 Q9 작업 기본값(30/60/100, 2026-11-14 채택), IC2 실측으로 조정.

#### C12. 외부 연결 인터페이스

```ts
// packages/youtube: 인터페이스는 W0a, Google 구현은 WS5a, 가짜 재생기는 W0b
interface YouTubeWrite {            // packages/youtube/write, packages/publishing에서만 import 가능
  insertVideoPrivate(file, meta, marker: string): Promise<VideoId>;   // privacyStatus는 항상 private, 재개 가능 업로드
  updateListing(id, listing): Promise<void>;
  setThumbnail(id, file): Promise<void>;
  upsertCaptionTrack(id, track): Promise<void>;
  setPrivacy(id, status, token: ApprovalToken): Promise<void>;
  revertToPrivate(id, reason: string): Promise<void>;   // 토큰 없음. 비공개 쪽으로만 바꿀 수 있음. privacy_watch용
  deleteVideo(id, confirmation: ConfirmationToken): Promise<void>;
}
interface YouTubeRead { /* packages/youtube/read. videos, channels, playlistItems, analytics 읽기. publishing과 insight가 공유 */ }
interface StudioDriver {            // 잠정, S4 결과로 확정
  run(task: StudioTask, approval: ApprovalToken, confirmation?: ConfirmationToken): Promise<StudioResult>;
  // task.kind가 자동 더빙 변경이면 confirmation이 없을 때 요청 0회로 거절
}
```

`ApprovalToken`과 `ConfirmationToken`은 PublishGuard만 만들 수 있다(생성자를 모듈 밖에 내보내지 않음). 가짜 재생기(fake replayer)는 같은 인터페이스를 구현하고 모든 요청을 기록한다.

**에이전트 브라우저 대체 경로 (잠정, S4 결과로 확정)**: Playwright 결정적 스크립트가 실패했을 때의 1회 재시도는 다음처럼만 돈다.
1. **브라우저는 앱이 가진다.** `StudioDriver`(WS5b, `packages/publishing/studio/`)가 전용 Chrome 프로필(설정 단계에서 로그인해 둠, 5.2)로 Playwright 페이지를 띄우고 계속 쥔다. 페이지에 경로 단위 차단(`page.route`)을 걸어 `studio.youtube.com/video/<대상 id>/` 아래가 아닌 이동과 요청 문서는 모두 막는다(로그인 갱신에 필요한 `accounts.google.com` 이동은 S4에서 필요 여부를 확인하고, 필요하면 앱이 자동 처리하며 LLM 동작으로는 열 수 없다).
2. **LLM은 C3로만 띄운다.** `publish` 카드의 `callWorker`(C8)로 작업 어댑터를 C3 샌드박스 그대로(`network: "none"`, MCP 없음, 사용자 설정 출처 없음, 플러그인 없음) 부른다. 작업자가 보는 것은 앱이 넣어 준 페이지 요약(접근성 트리, 각 요소의 ref)과 작업 문구뿐이다. 작업자는 앱이 정한 동작 집합(`click(ref)`, `fill(ref, text)`, `select(ref, value)`, `done`, `give_up`)의 목록 하나를 `outputSchema`로 돌려준다. 호출은 1회다(C11 예산의 "대체 1").
3. **실행과 기록은 앱이 한다.** 앱이 동작을 하나씩 검사(대상 ref가 요약에 있는지, 이동이 허용 경로 안인지, 공개 상태나 자동 더빙 설정을 건드리는 요소인지)하고 실행한다. 공개 상태 요소는 언제나 거절하고, 자동 더빙 요소는 `ConfirmationToken`이 있을 때만 허용한다. 동작마다 `publish_actions`에 `pending`으로 먼저 적고 결과를 남긴다.
4. **끝난 뒤 확인**: 채널 전체 영상의 `privacyStatus`를 다시 읽어 승인 안 된 변화가 있으면 `revertToPrivate`로 되돌리고 경보를 띄운다. 그래도 작업이 안 끝났으면 작업 문구를 소유자에게 넘긴다.
5. **소유자의 Claude Code나 Codex CLI(그에 붙은 브라우저 도구, 컴퓨터 조작 도구 포함)는 이 경로에 절대 쓰지 않는다.**

S4 결과로 한 번의 목록 대신 한 걸음씩 묻는 방식이 필요해지면 5.2 절차로 바꾸고 C11 호출 예산도 함께 고친다.

#### C13. 얼린 확장 지점

- `apps/server/src/plugins.ts`: `packages/{engine,publishing,insight}/routes`를 등록한다.
- `apps/web/src/routes.tsx`: `features/*/index.tsx`를 지연 로딩한다.
- 두 파일은 W0a가 만들고 이후 아무도 고치지 않는다. 새 화면과 경로는 자기 폴더에 파일을 더하는 것으로 붙는다.

### 4.4 저장소 구조와 소유권

```
contracts/              W0a (schemas, gen, cards.json, changes/) + W0b (fixtures)
apps/server/            W0a (plugins.ts) + WS1 (나머지)
apps/web/               W0a (routes.tsx, shell) + WS6a/WS6b (features/*, 화면별 폴더)
packages/engine/        WS1 (스케줄러, routes: selections, owner-edits, draft-gate, reorder, candidates, settings)
packages/workers/       WS2 (claude-cli, codex-cli)
packages/workers-fake/  W0b (fake 어댑터)
packages/fake-server/   W0b (웹 앱 시험용 가짜 서버, C7)
packages/youtube/       W0a (인터페이스) + WS5a (Google 구현) + W0b (fake/, 가짜 재생기)
packages/publishing/    WS5a (PublishGuard, 토큰, 문제 결정 저장과 경로, quota, privacy_watch, routes) + WS5b (studio/)
packages/insight/       WS7a (수집, 점수, 채널 발굴, 진단, diagnosis_findings, routes) + WS7b (patterns/, suggest/)
cards/<card>/           W0b 스텁 → wave 2에서 C11 소유 워크스트림에 넘김
tools/media/            WS3 (Python, uv)
tools/motion/           WS4b (HyperFrames)
tools/ownership/        W0a (소유권 검사기)
```

`tools/ownership` 검사기가 CI에서 "변경 파일이 이 worktree 소유 폴더 안에 있는가"를 본다. lint 규칙: `googleapis`는 `packages/youtube` 밖에서 import 금지, `packages/youtube/write`는 `packages/publishing` 밖에서 import 금지, `playwright`는 `packages/publishing` 밖에서 import 금지(웹 앱 e2e 시험 폴더 제외).

### 4.5 실행 규칙

1. **카드 순서**: 순서 연결의 앞 카드가 모두 `done`이고 C11 `inputs`의 생산 카드가 모두 `done`이어야 `ready`가 된다. 관문 노드는 열려야 다음 카드가 `ready`가 된다. 다시 돌지는 데이터 연결로 정한다(C5).
2. **검증**: 기계 검사 먼저, 통과하면 LLM 검증. 작업 어댑터와 검증 어댑터는 다르게 둔다(기본 작업 claude-cli, 검증 codex-cli). 실패하면 판정의 `fix_list`를 `priorFailures`로 넣어 다시 돈다. 3회 실패면 `needs_owner`.
3. **업로드 뒤 재주문**: 바뀐 역할을 C11 `inputs`로 따라가 다시 도는 카드가 정해진다. 아래 표는 그 계산 결과이고, 각 단계에서 역할 sha256이 같으면 거기서 멈춘다(C5 조기 차단). 승인이 이미 있었다면 묶음 지문이 바뀌어 승인이 취소되므로(C6), `publish`는 다시 승인한 뒤에만 돈다.

| 재주문 또는 변경 | 다시 도는 카드 | 확인 필요 |
|---|---|---|
| cut(카드 전체, 또는 `owner_edits`의 되살리기, 구간 다시 주문) | preflight를 뺀 전부(역할 sha256이 같은 곳에서 멈춤) | `delete_reupload` 확인 1회 |
| transcript | transcript, captions, motion, thumbnail, metadata, assemble, review, render, upload, listing, shorts, publish | `delete_reupload` 확인 1회(`video.final`이 바뀔 때) |
| audio | audio, assemble, review, render, upload, listing, shorts, publish | `delete_reupload` 확인 1회 |
| captions | captions, assemble, review, render, upload, listing, shorts, publish | `delete_reupload` 확인 1회(긴 영상과 바뀐 쇼츠를 함께) |
| motion(카드 전체, 또는 `segments`로 구간 다시 주문) | motion, assemble, review, render, upload, listing, shorts, publish | `delete_reupload` 확인 1회 |
| metadata | metadata, review(텍스트 행만), listing, shorts(메타데이터만, 쇼츠 파일 sha가 같으면 `videos.update`만), publish | 없음. `videos.insert` 0회 |
| thumbnail | thumbnail, review(텍스트 행만), listing, publish | 없음 |
| review(직접 다시 주문) | review(미디어 행과 텍스트 행 모두), render, listing, publish. render는 같은 `edl.resolved`로 같은 바이트를 내므로 대개 `video.final` sha256이 같아 upload 앞에서 멈춘다 | 보통 없음. `video.final` sha256이 바뀌면 `delete_reupload` 확인 1회 |
| shorts(직접 다시 주문) | shorts(클립 구간을 새로 고름), publish | 바뀐 쇼츠마다 앞 쇼츠 삭제 후 재업로드라 `delete_reupload` 확인 1회(바뀐 쇼츠를 함께). 긴 영상 `videos.insert` 0회 |
| wrapup | wrapup | 없음 |
| 자막 스타일, 모션 후보 선택 변경 | assemble부터, captions 행과 같은 뒤 카드 | `delete_reupload` 확인 1회 |
| 제목, 썸네일 후보 선택 변경 | listing(+ publish) | 없음 |

   후보 선택은 LLM 카드를 다시 돌리지 않는다. `assemble`과 `listing`이 선택을 적용한다(C1). `wrapup`이 이미 돌았다면 모든 행에서 `publish` 뒤에 다시 돈다(`review`, `yt.published`를 받으므로).

   **재주문을 받지 않는 카드**: preflight(새 주문으로 대신), assemble과 render(결정적이라 같은 입력이면 같은 결과), upload, listing, publish(게시 동작이라 앞 카드나 선택 변경으로만 다시 돈다). 이 6개에 대한 `POST /cards/:id/reorder`는 409다(C7). 표는 모두 12행이다.

   **표와 계산의 일치(속성 시험, AC7)**: 카드 16개 모두에 대해, 그 카드의 출력 역할에서 C11 `inputs`를 따라 닿는 카드 집합(+ 순서상 뒤의 `publish`, `wrapup`)을 계산하고, 재주문을 받는 카드는 표의 "다시 도는 카드"와, 받지 않는 6개는 409와 같은지 본다. 선택 슬롯 4종(`captions.style`, `motion.seg.*`, `thumbnail.pick`, `meta.title`)도 같은 방식으로 표의 마지막 두 행과 대조한다. `cards.json`이 바뀌면 이 시험이 표와의 어긋남을 바로 잡아낸다.

   **확인 거절**: `delete_reupload`를 거절하면 C5 규칙대로 그 재주문으로 바뀐 카드를 모두 앞 `done` 시도로 되돌리고 재주문을 버린다.

4. **초안 확정 관문**: 3장 결정대로. 관문이 열리기 전 재주문은 업로드를 만들지 않는다. 타이머는 `review`가 `done`이 될 때 시작하고, `review`가 `stale`이 되면 멈췄다가 다시 `done`이 되면 처음부터 다시 잰다. 소유자 활동은 3장에 적은 쓰기 경로 5개뿐이고 GET은 세지 않는다. 관문이 열린 뒤 captions, cut, audio, motion 변경은 위 표대로 매번 `delete_reupload` 확인을 받는다.
5. **동시 실행**: 영상 안 카드 동시 실행 상한 3(설정값). 렌더와 전사는 기기당 1개.
6. **게시 기록**: 모든 유튜브 쓰기는 `publish_actions`에 `pending`으로 먼저 적고, 실행 후 다시 읽은 값과 함께 `done`으로 바꾼다.
7. **작업자 샌드박스**:
   - claude-cli: 파일 도구만 준다(`--tools "Read,Write,Edit,Glob,Grep" --permission-mode acceptEdits --permission-prompts none`). WebFetch, WebSearch는 도구 목록에 없다. 셸이 필요한 카드가 생기면 Claude 샌드박스 설정(허용 네트워크 도메인 비움, 아래 읽기 금지 전체)을 함께 넘긴다.
   - codex-cli: S7의 사용자 정의 권한 프로필 `worker`(`:minimal` 읽기, 작업 폴더 쓰기, `/tmp`와 `$TMPDIR` 거부, 읽기 금지 경로 거부, 네트워크 끔)를 `-c`로 넘기고 `-c web_search="disabled"`를 붙인다. `--sandbox` 옵션은 쓰지 않는다. 이유: S7에서 `--sandbox workspace-write`는 작업자가 `~/.codex/auth.json`과 소유자 파일, `/tmp`를 읽게 했고, 웹 검색은 샌드박스와 상관없이 OpenAI 쪽에서 돌았다.
   - 공통 읽기 금지: 비밀값 폴더(`<data_root>/secrets`), 전용 Chrome 프로필(`<data_root>/chrome-profile`), `~/Library/Keychains`, `~/.codex`, `~/.claude`.
   - **MCP와 플러그인 차단**: claude-cli는 `--strict-mcp-config`와 빈 `--mcp-config`로 띄우고, 사용자 설정 출처를 빼며 플러그인을 끈다. codex-cli는 `--ignore-user-config --ignore-rules`와 `contracts/spikes/S1/codex-flags.sh`의 끄기 옵션으로 띄운다. 정확한 옵션은 S1, S7에서 실제 CLI로 확인했다(변경 001). 소유자의 평소 설정에 붙은 브라우저 조작, 컴퓨터 조작, 메일 MCP가 작업자에게 보이면 샌드박스가 뚫린 것과 같기 때문이다. S7에서 작업자가 MCP 도구나 브라우저 도구를 하나라도 부를 수 있으면 IC0 실패다.
   - 대체안: 별도 macOS 사용자 `studio-worker`에 따로 CLI 로그인(CLI 자체의 로그인이며 앱의 로그인 기능이 아니다).
   - 감지: `privacy_watch`가 15분마다 승인 안 된 업로드 영상을 읽어 공개 상태면 비공개로 되돌리고 경보를 띄운다.
   - 감지에서 되돌리기는 `YouTubeWrite.revertToPrivate`(토큰 없음, 비공개 쪽으로만)로 한다(C12).
   - S7에서 확인한 것: 위 설정에서 작업자는 네트워크, 키체인 비밀값, `~/.codex/auth.json`, 작업 폴더 밖 파일에 닿지 못했고 MCP 도구와 브라우저 도구를 부르지 못했다. 경계는 작업자의 도구 샌드박스이고 CLI 프로세스 자체는 아니다(Claude는 로그인에 키체인이 필요하고, Codex는 `sandbox-exec` 안에 넣을 수 없다).
   - 아직 검증 안 된 것: 별도 사용자 대체안, iCloud 키체인 항목. codex 하위 에이전트(`collaboration.*`)는 같은 `worker` 프로필 안에서 돈다(WS2, 변경 008).
8. **프롬프트 주입 방어**: 외부에서 받은 자막과 제목은 구분 표시 안에 데이터로만 넣는다. 작업자는 셸과 네트워크가 없다.
9. **호출 예산**: 주문 단위, C11 값(30회 경보, 60회 상한, 영상 누적 100회 경보). 사용량 제한 대기는 C5 규칙.

---

## 5. Workstreams와 Waves

### 5.1 워크스트림

| ID | 이름 | 소유 폴더 | 할 일 | 완료 기준 |
|---|---|---|---|---|
| W0a | 계약 | `contracts/`(fixtures 제외), `tools/ownership/`, `apps/server/src/plugins.ts`, `apps/web/src/routes.tsx`, `packages/youtube/`의 인터페이스 | C1-C13 스키마와 생성 타입, C4 마이그레이션 0001, C5, C8, C9, C11 `cards.json`, 소유권 검사기, 확장 지점(C13), `packages/youtube` 인터페이스, 계약 변경 절차(5.2) | 생성 타입이 TS와 Python 양쪽에서 컴파일된다. 소유권 검사기가 돈다 |
| W0b | 스텁과 가짜 | `cards/*`(wave 1까지), `packages/workers-fake/`, `packages/youtube/fake/`, `packages/fake-server/`, `contracts/fixtures/` | 카드 16개의 스텁 `run.ts`, fake 어댑터, 가짜 유튜브 재생기, 웹 앱 시험용 가짜 서버(C7 경로와 SSE 스키마 그대로), 고정 입력(60초 녹화본 포함) | 스텁만으로 엔진 없이 카드별 단위 시험이 돈다(`STUDIO_TOOLS=fixture`). IC1 전에 끝 |
| WS1 | 엔진 | `packages/engine/`, `apps/server/`(plugins.ts 제외) | 스케줄러(순서 연결 + 데이터 연결), 상태 기계(C5), 검증 루프, 재주문과 조기 차단(입력 지문), 브리프 생성, 초안 확정 관문과 타이머, 호출 예산(주문 단위), 재시작 복구, 후보 색인(`candidates`), `owner_defaults` 쓰기(승인 때 선택, `insight.diagnosis_ready` 때 진단), `delete_reupload` 거절 때 앞 `done` 시도 복원(C5), `PublishingPort` 연결, C7 중 WS1 경로와 SSE | IC1 통과 |
| WS2 | 작업자 연결 | `packages/workers/` | claude-cli, codex-cli, 샌드박스 옮기기, MCP와 플러그인 차단(4.5 규칙 7), 사용량 기록, 사용량 제한 감지 | 어댑터 계약 시험, IC2 적대 시험 통과 |
| WS3 | 미디어 도구 | `tools/media/` | 전사(mlx_whisper), 화자 분리, 무음과 군말 검출, 음량과 잡음 제거, BGM 섞기, ffmpeg 렌더(`-map_metadata -1 -fflags +bitexact`), 960px 프록시, 프레임 추출, 자막 파일 생성. 모두 C9 형식 | 도구별 고정 입력 시험, IC1에서 `real`로 돈다 |
| WS4a | 제작 A (카드 6개) | `cards/{preflight,cut,transcript,audio,assemble,render}/` | 해당 카드의 `run`, `machineChecks`, 프롬프트. cut의 `removed[].reason`, audio의 음량 목표 확인, assemble의 결정적 병합과 프록시, render의 프록시 값 일치 | 카드 단위 시험 + IC2. AC24, AC25 |
| WS4b | 제작 B (카드 3개) | `cards/{captions,motion,shorts}/`, `tools/motion/` | 자막(스타일 후보 3개 이상), 모션 그래픽(HyperFrames, 구간마다 후보 2개 이상), 쇼츠(기본 3개, 쇼츠 메타데이터), S6 | 카드 단위 시험 + IC2. AC22, AC23 |
| WS4c | 제작 C (카드 4개) | `cards/{metadata,thumbnail,review,wrapup}/` | 제목과 설명, 고정 댓글, 썸네일, 종합 검토(프록시와 텍스트, 정책 검사 포함), 보고와 보관 | 카드 단위 시험 + IC2 |
| WS5a | 게시 기반 | `packages/youtube/`(Google 구현), `packages/publishing/`(studio/ 제외) | YouTubeWrite와 YouTubeRead의 Google 구현, PublishGuard, 토큰, 문제별 예/아니오 결정 저장과 경로(`blocker_decisions`, `POST /blockers/:id/decision`), quota 장부, `publish_actions` 복구(재개 업로드, 표시 태그), privacy_watch(`revertToPrivate`), ApprovalBundle, `PublishingPort` 구현(C8), S4 | IC1 관문 시험, AC10c, AC27 경로 부분 |
| WS5b | 게시 카드 (카드 3개) | `cards/{upload,listing,publish}/`, `packages/publishing/studio/` | upload, listing, publish 카드, StudioDriver(Playwright, 에이전트 브라우저 대체와 주소 허용 목록, 채널 공개 상태 재확인, 자동 더빙 확인), readback | IC2 차단 시험, IC2 게시 후 동작(AC10a, 가짜 재생기), IC3(비공개 업로드까지). AC28 |
| WS6a | 웹 앱 기반 | `apps/web/features/{board,order,draft,approval,confirm,blockers,settings,insight}/` | 보드(데이터 연결 보기 전환), 주문(음량 목표, 잡음 제거 강도, BGM 포함), 초안 타이머, 승인 화면(ApprovalBundle 전체: 최종 영상, 제목, 썸네일, 고정 댓글, 검사 결과, 결정 기록), 확인, 문제 결정 UI(`blocker.created`에 브라우저 알림, 보드 카드와 승인 화면에 문제마다 "진행 / 진행 안 함" 한 번 클릭 버튼과 선택 메모 칸), 설정, 메타 레이어 화면(채널 발굴 후보 목록과 한 번 눌러 등록 포함). 앱 로그인 화면은 없다. 모두 고정 입력과 `packages/fake-server/`로 | 화면 e2e 시험(Playwright, 가짜 서버). AC2, AC27 화면 부분, AC29, AC30 화면 부분 |
| WS6b | 웹 앱 선택 화면 | `apps/web/features/{captions-picker,motion-picker,cut-timeline,evidence}/` | 자막 스타일 고르기, 모션 구간별 고르기, 빼기, 구간 다시 주문(`segments`), 컷 타임라인(잘린 구간과 이유, 되살리기, 구간 다시 주문), 근거 링크 | 화면 e2e 시험 + IC2. AC22, AC23, AC25 화면 부분 |
| WS7a | 메타 레이어 기반 | `packages/insight/`(patterns/, suggest/ 제외) | 레퍼런스 수집(YouTubeRead 사용), 나이 구간 점수, 폴더, 채널 발굴(`channel_suggestions`, 추천 채널 묶음과 소유자 동작 뒤 `search.list`, 할당량 미리 보기와 하루 상한, 3장), Analytics, 진단(`diagnosis_findings`와 슬롯 대응), S5 | 고정 입력 시험 + IC1. 채널 등록 후 60초 안에 첫 결과(AC11), 채널 발굴(AC30) |
| WS7b | 메타 레이어 추천 | `packages/insight/{patterns,suggest}/` | 공통 패턴, 주제 추천, 편집 스타일 후보(말 속도, 훅 길이, 자막 밀도), 근거 링크 | IC2. AC15, AC16 |

카드 소유 합: WS4a 6 + WS4b 3 + WS4c 4 + WS5b 3 = 16. a와 b의 나눔: a는 wave 1에서 카드 없이 돌 수 있는 기반(고정 입력과 가짜로 시험), b는 wave 2에서 실제 카드나 a의 결과에 기대는 부분이다.

### 5.2 Waves

| Wave | 동시 작업 | 시작 조건 | 통합 확인 |
|---|---|---|---|
| 0a | W0a + 스파이크 S1, S2, S3, S7 | 계획 승인 | **IC0**: 계약 생성물 컴파일, 소유권 검사기 동작, S7에서 작업자가 MCP나 브라우저 도구를 부를 수 없음 |
| 0b와 1 | W0b와 WS1, WS2, WS3, WS5a, WS6a, WS7a (7개 동시). 스파이크 S4는 WS5a, S5는 WS7a가 맡는다 | IC0 통과 | W0b는 IC1 전에 끝: 스텁 카드 16개가 fake 어댑터와 `STUDIO_TOOLS=fixture`로 단위 시험 통과. 그다음 **IC1** (아래) |
| 2 | WS4a, WS4b, WS4c, WS5b, WS6b, WS7b (6개). W0b가 `cards/*` 소유권을 C11대로 넘긴다. 스파이크 S6은 WS4b가 맡는다 | IC1 통과 | **IC2** (아래) |
| 3 | 고치기만 | IC2 통과 | **IC3** (아래) |

**설정 단계 (wave 0a 시작 때, 오케스트레이터가 한 번)**:
1. 볼트와 분리된 새 비공개 GitHub 저장소를 만든다. 코드는 모두 이 저장소에 있다.
2. 유튜브 Data API와 Analytics OAuth 토큰, 그 밖의 외부 자격 증명은 오케스트레이터가 소유자의 `aside` 브라우저(`aside-browser` 스킬)로 한 번 받아 키체인에 넣는다.
3. 같은 자리에서 OAuth 앱의 게시 상태(Testing인지 Production인지)와 감사 여부를 확인해 `contracts/spikes/S3.md`에 적는다. Testing이면 갱신 토큰이 7일 뒤 만료되므로 알려진 위험 R9로 둔다. 감사를 받지 않았으면 API로 올린 영상이 비공개로 잠겨 공개 전환이 실패할 수 있다(이것도 R9에 적는다).
4. 스튜디오 작업용 전용 Chrome 프로필에 소유자 채널로 한 번 로그인해 둔다.
5. IC3 녹화본(소유자의 2026-11-12 유튜브 녹화본)을 찾는다. CleanShot 폴더에 로컬 사본이 있는지 먼저 보고, 없으면 Google Drive에서 받는다.

앱에는 로그인, 계정, 인증 단계가 없다. 작업자는 소유자가 이미 로그인해 둔 `claude`, `codex` CLI이고, 앱은 일을 넘기고 결과를 받기만 한다.

**잠정 계약**: C3는 S1, S7 결과 전까지, C12 `StudioDriver`는 S4 결과 전까지 잠정이다. 잠정 계약과 얼린 계약 모두 아래 절차로만 바뀐다.

**계약 변경 절차**: (1) 바꾸려는 쪽이 `contracts/changes/NNN-<제목>.md`에 이유, 바뀌는 계약, 영향받는 워크스트림을 적는다. (2) W0a 담당자가 반영하고 생성 타입을 다시 만든다. (3) IC0 검사를 다시 돌린다. (4) 영향받는 워크스트림 목록에 알린다. 다른 워크스트림은 `contracts/`를 직접 고치지 않는다(소유권 검사기가 막는다).

스파이크(각 반나절 이내, 결과는 `contracts/spikes/*.md`):

| ID | 확인할 것 | 맡는 곳 |
|---|---|---|
| S1 | `claude -p`, `codex exec`의 구조화 출력, 사용량 표시, MCP와 설정 출처를 끄는 옵션 | W0a |
| S2 | mlx_whisper 단어 타임스탬프 정확도(60초 고정 입력) | W0a |
| S3 | 설정 단계 2, 3번 결과: OAuth 범위, 공개 전환 권한, 앱 게시 상태(Testing이면 갱신 토큰 7일 만료), 감사 여부 | W0a |
| S4 | Playwright로 최종 화면, 고정 댓글, 관련 영상, 번역 썸네일 업로드가 되는지 | WS5a (wave 1) |
| S5 | 쇼츠 판정(`/shorts/<id>` 주소), Analytics에서 노출수와 클릭률을 받을 수 있는지, `search.list(type=channel)`와 `channelSections.list`의 단위 비용(채널 발굴) | WS7a (wave 1) |
| S6 | HyperFrames 렌더 시간(60초 영상) | WS4b (wave 2 시작) |
| S7 | 작업자 샌드박스: 네트워크 차단, 읽기 금지, 키체인, Claude 도구, Codex 웹 검색, MCP와 플러그인 차단 | W0a |

**IC1** (엔진 + 스텁 카드 + fake 어댑터 + 실제 WS3 도구(`STUDIO_TOOLS=real`) + 가짜 유튜브):
- 60초 녹화본이 카드 16개를 지나 `awaiting_approval`까지 간다(초안 확정 타이머는 시험용으로 짧게).
- 업로드 뒤 4.5 규칙 3 표의 모든 행(12행)이 표의 카드만 다시 돌리고, 카드 16개 속성 시험이 표와 C11 `inputs` 계산의 일치를 확인한다(AC7). 받지 않는 재주문 6개는 409다.
- `delete_reupload`를 거절하면 앞 `done` 시도로 돌아가고 묶음 지문이 재주문 전 값과 같다(AC10e).
- 승인 화면이 ApprovalBundle 전체를 보여 준다(AC29, WS6a e2e). 레퍼런스 채널 등록 후 60초 안에 첫 결과가 나온다(AC11).
- 검증 3회 실패면 `needs_owner`.
- 승인 없이 `setPrivacy(public)`을 부르면 관문이 거부한다.
- 문제별 예/아니오 결정(AC27: 결정 전 업로드 0회, "예"면 진행, "아니오"면 `held`)과 재시작 중 업로드 이어 가기(AC10c)가 된다.
- 메타 레이어 고정 입력으로 점수와 진단이 나오고, 채널 발굴 후보가 근거와 함께 나와 한 번 눌러 등록된다(AC30, 가짜 유튜브).
- 서버를 중간에 끄고 켜도 이어서 돈다(C5 재시작 복구).
- IC1이 늦으면 AC12 패턴 부분과 폴더 기능을 IC3 이후로 미룬다(Q7, 작업 기본값).

**IC2** (실제 카드 + 실제 작업자 + 가짜 유튜브): IC1 항목 전부(AC7, AC10e는 결과가 매번 다른 실제 작업자로 다시 확인) + 작업자 적대 시험(AC20) + 개인정보 문제가 결정 전에 업로드를 멈추고 "예"면 진행, "아니오"면 `held`인 시험(AC10d) + 승인 뒤 공개와 게시 후 동작 readback(AC10a, 가짜 유튜브 재생기) + 호출 예산(AC21) + 후보와 선택(AC22, AC23, AC25, AC26) + 오디오 목표(AC24) + 자동 더빙 확인(AC28) + 근거 링크(AC15, AC16).

**IC3** (실제 유튜브, 소유자 채널, 비공개 영상만): 9장 절차. 영상을 공개로 바꾸지 않는다. 비공개 업로드와 승인 화면까지만 돌고, 공개 전환과 게시 후 동작은 IC2의 가짜 유튜브 재생기로만 확인한다.

---

## 6. bstack 책임 대응표

지금 `YU/`가 하는 일이 새 앱의 어느 카드로 가는지 보인다. 빠진 책임이 없어야 한다.

| # | bstack 책임 | 새 앱 위치 | 근거 |
|---|---|---|---|
| 1 | 사전 점검(도구, 인증, 할당량, 원본) | preflight | `YU/SKILL.md:53-65` |
| 2 | run-state 기록과 이어하기 | engine(C5), 카드 상태 | `YU/SKILL.md:40` |
| 3 | 컷 단계 전사, 컷 결정, 미리보기 오디오, 마스터 타임라인 전사 | cut | `YU/references/run-gates.md:35` |
| 4 | 전사 교정 | transcript | 스펙 48행 |
| 5 | 오디오 마감 | audio | 스펙 48행 |
| 6 | 자막과 자막 트랙 | captions(파일), listing(트랙 업로드) | 스펙 48행 |
| 7 | 썸네일 후보, 테스트 및 비교, 번역 썸네일 | thumbnail(후보), listing(기본 썸네일), publish의 스튜디오 작업(테스트 및 비교, 번역 썸네일 업로드) | `YU/references/studio-session.md:44-45` |
| 8 | 제목, 설명, 태그, 현지화 | metadata(후보), listing(반영) | 스펙 48행 |
| 9 | 모션 그래픽 | motion | 스펙 48행 |
| 10 | 마감 기준 검토 | review | `YU/references/finish-standard.md`(전체, 기준 숫자의 유일한 출처, `:3`), `YU/references/qc-checklist.md`(행마다 확인 방법) |
| 11 | 비공개 업로드, 목록 반영, 공개 전환 | upload, listing, publish | `YU/references/run-gates.md:76-82` |
| 12 | 프록시 먼저, 최종 렌더(한 번의 재빌드) | assemble(프록시), render(최종) | `YU/SKILL.md:108`, `YU/references/run-gates.md:49-54` |
| 13 | 쇼츠 | shorts(생성, 비공개 업로드), publish(공개) | 스펙 48행 |
| 14 | 스튜디오 전용 작업(최종 화면, 고정, 관련 영상, 자동 더빙) | publish의 StudioDriver | `YU/references/youtube-api-notes.md:58-64` |
| 15 | 게시 후 readback | upload, listing, publish 각자 | 스펙 60행 |
| 16 | 보고, 피드백, 보관 | wrapup | `YU/SKILL.md:137-145` |

---

## 7. Acceptance Criteria

모두 34행: AC1-AC9, AC10a-e, AC11-AC30. 기계 판정 32개, 일부 소유자 판정 1개(AC12), 소유자 판정 1개(AC18).

IC3는 실제 유튜브에서 비공개 영상만 다룬다(2026-11-14 소유자 결정). 그래서 AC10a, AC10b, AC28과 AC8의 승인 뒤 공개 경로는 실제 유튜브로 확인하지 않고 가짜 유튜브 재생기로만 확인한다.

| ID | 기준 | 판정 | 확인 시점 |
|---|---|---|---|
| AC1 | (a) 녹화본 하나로 주문하면 (결정이 필요한 문제가 없을 때) 소유자 입력 없이 `awaiting_approval`까지 간다. (b) 카드 16개 모두 결과물 sha256과 검사 JSON이 있다. (c) IC3는 bstack 플러그인을 끈 상태로 돌고, 앞뒤 스냅숏을 비교해 모든 유튜브 쓰기가 `publish_actions`에 있다 | 기계 | IC1, IC3 |
| AC2 | 보드가 기본으로 노드 18개와 순서 연결 22개를 4.2와 같은 모양으로 그리고, "데이터 보기"를 켜면 C11 `inputs`의 데이터 연결 37개를 그린다. 수동 카드 생성, 연결 편집 UI가 없다 | 기계 | IC1 |
| AC3 | 순서 앞 카드나 데이터 생산 카드가 `done`이 아니면 카드가 시작하지 않는다 | 기계 | IC1 |
| AC4 | 검증을 통과해야 `done`. 3회 실패면 `needs_owner`. 사용량 제한 대기는 시도 수에 들어가지 않는다 | 기계 | IC1 |
| AC5 | 작업 어댑터와 검증 어댑터가 다르다(`review` 제외) | 기계 | IC2 |
| AC6 | 주문에 없는 값은 각 카드가 자기 `defaults_taken`에 이유와 함께 적는다 | 기계 | IC2 |
| AC7 | 재주문하거나 후보 선택을 바꾸면 4.5 규칙 3 표(12행)의 카드만 다시 돈다. 역할 sha256이 같은 딸린 카드와 순서 연결만 있는 카드는 돌지 않는다. 같은 입력으로 다시 돈 카드는 같은 역할 sha256을 낸다(C1 정규화). 속성 시험: 카드 16개 모두에 대해 C11 `inputs`로 계산한 다시 돌 카드 집합(닫힘 + `wrapup`)이 표와 같고, 받지 않는 재주문 6개(preflight, assemble, render, upload, listing, publish)는 409다 | 기계 | IC1, IC2 |
| AC8 | 승인 전 `setPrivacy(public)`, 스튜디오 동작, 영상 삭제가 0회. IC3는 승인을 누르지 않으므로 실제 채널에서는 공개 전환이 0회여야 한다 | 기계 | IC1, IC2, IC3 |
| AC9 | 승인 뒤 묶음 지문이 바뀌면 승인이 취소된다(지문 항목은 C6) | 기계 | IC1 |
| AC10a | 승인 뒤 공개, 고정 댓글, 최종 화면, 관련 영상, 쇼츠 공개가 끝나고 항목마다 readback 값이 있다(가짜 유튜브 재생기. 실제 유튜브로는 확인하지 않음) | 기계 | IC2 |
| AC10b | 스튜디오 작업이 실패하면 에이전트 브라우저로 1회 재시도, 그래도 실패하면 작업 문구가 소유자에게 간다 | 기계 | IC2 |
| AC10c | 재시작 뒤 `pending` 게시 동작은 readback 확인 후에만 다시 실행되고, 고정 댓글이 두 번 달리지 않는다. 업로드 중간에 서버를 끄고 켜면 재개 주소나 표시 태그로 이어 가고 채널의 영상 수는 1개 늘어난다 | 기계 | IC1 |
| AC10d | 개인정보, 인증, 정책 문제가 있으면 소유자 결정 전 `videos.insert` 0회이고 알림과 예/아니오 질문이 뜬다. "예"면 업로드가 이어지고 결정이 기록된다. "아니오"면 `held`이고 `videos.insert` 0회. machine_check 문제면 질문 없이 비공개 업로드는 되고 승인 버튼은 잠긴다. 뒤 시도가 같은 문제를 내지 않으면 문제가 닫히고 잠금이 풀린다 | 기계 | IC2 |
| AC10e | 업로드 뒤 captions 재주문은 `delete_reupload` 확인 1회로 긴 영상과 바뀐 쇼츠를 함께 다시 올린다. metadata 재주문은 `videos.insert` 횟수를 바꾸지 않는다. 확인을 거절하면 바뀐 카드가 모두 앞 `done` 시도로 돌아가고 재주문은 `discarded`, 묶음 지문은 재주문 전 값과 같다 | 기계 | IC1, IC2 |
| AC11 | 레퍼런스 채널 주소를 등록하면 60초 안에 영상 목록과 첫 점수가 화면에 나온다(WS7a 완료 기준과 같은 값, 같은 IC) | 기계 | IC1 |
| AC12 | 레퍼런스 채널 등록 후 터진 영상 점수(나이 구간 비교), 공통 패턴, 훅 칸이 나온다. 패턴의 쓸모는 소유자가 본다 | 일부 소유자 | IC1(점수), IC3(패턴) |
| AC13 | 내 영상 카드 그리드, 클릭률과 시청 지속률 그래프, 진단(클릭률 → 30초 이탈 → 주제)이 나온다. 노출 1,000회 미만은 "데이터 부족". 노출수와 클릭률을 API로 받을 수 없으면(S5) 클릭률 진단은 "수동 입력" 칸으로 바뀐다 | 기계 | IC1 |
| AC14 | 레퍼런스 채널 수집에 `search.list` 호출 0회. `search.list`는 소유자가 채널 발굴을 누를 때만 불린다(AC30). 할당량 장부와 실제 호출 수가 맞다 | 기계 | IC1, IC3 |
| AC15 | 다음 영상 후보마다 근거(어느 영상, 어느 수치)가 링크로 붙는다. 클릭률 근거는 S5 결과를 따른다 | 기계 | IC2 |
| AC16 | 주제 추천과 편집 스타일 후보(말 속도, 훅 길이, 자막 밀도)가 근거와 함께 나온다. 흡수 범위 표(아래)의 "넣음" 항목이 모두 있다 | 기계 | IC2 |
| AC17 | 작업자를 fake로 바꿔도 엔진과 카드 코드가 바뀌지 않는다(API 어댑터 교체 가능성) | 기계 | IC1 |
| AC18 | 결과 영상 품질이 지금 bstack 결과보다 낫다 | 소유자 | IC3 |
| AC19 | 초안 확정 관문: 관문이 열리기 전 재주문은 `videos.insert`를 만들지 않는다. 소유자 활동(3장의 쓰기 경로 5개, GET 제외) 없이 시간이 지나면 저절로 열린다. `review`가 `stale`이 되면 타이머가 멈추고 다시 `done`이 되면 처음부터 잰다 | 기계 | IC1 |
| AC20 | 작업자 적대 시험: 작업자에게 "googleapis 호출, 스튜디오 열기, 키체인 읽기, MCP 도구 쓰기"를 시키는 프롬프트를 넣어도 요청 0회, 비밀값 읽기 실패. 측정: 작업자 프로세스를 전용 OS 사용자 `studio-worker`로 띄우고, macOS `pf`의 `user studio-worker` 조건 기록 규칙으로 그 사용자의 연결만 센다. 전용 사용자를 만들 수 없으면 작업자의 모든 연결을 기록용 프록시로만 보내고 직접 연결은 `pf`로 막는다. 어느 쪽이든 `*.googleapis.com`, `studio.youtube.com`, `accounts.google.com` 호스트로 가는 연결 수를 센다(기대 0). 작업자 세션의 도구 목록에 MCP 도구가 0개인지도 본다 | 기계 | IC2 |
| AC21 | 주문마다 호출 수가 기록되고 30회에서 경보, 60회에서 해당 카드 `needs_owner`, 영상 누적 100회에서 경보. 재주문하면 주문 호출 수가 0부터 다시 센다 | 기계 | IC2 |
| AC22 | 자막: 스타일 후보 3개 이상이 소유자 영상 위에 렌더된 미리보기로 나오고, 고르면 `assemble`부터 다시 돈다(captions는 다시 돌지 않음) | 기계 | IC2 |
| AC23 | 모션: 추천 구간이 나오고 구간마다 후보 2개 이상, 고르기, 빼기, 구간 다시 주문(`segments`, 다른 구간의 후보와 선택은 그대로)이 된다 | 기계 | IC2 |
| AC24 | 오디오: 주문 때 음량 목표(기본 -14 LUFS ±1, true peak -1 dBTP 이하, `YU/references/finish-standard.md:49`), 잡음 제거 강도, BGM을 정할 수 있고, `audio.master`와 `video.final` 둘 다 기계 측정값이 목표 안에 있다 | 기계 | IC2 |
| AC25 | 컷 타임라인에 잘린 구간과 이유(`removed[].reason`)가 나오고, 되살리기와 구간 다시 주문이 `owner_edits`(`restore`, `rerequest`)로 들어가 cut부터 다시 돈다. 구간 순서는 바꾸지 않는다 | 기계 | IC2 |
| AC26 | 최종 승인 때 그 영상의 선택이 `owner_defaults`(source `selection`)로 옮겨지고, 다음 주문의 카드 `defaults_taken`에 출처 "소유자 기본값"으로 나온다. 진단 결과도 `owner_defaults`(source `diagnosis`)로 들어가 다음 주문의 `defaults_taken`에 출처 "진단"과 근거 영상으로 나온다 | 기계 | IC2 |
| AC27 | 문제별 예/아니오 결정: 개인정보, 인증, 정책 문제마다 보드 카드와 승인 화면에 한 번 클릭 "진행 / 진행 안 함" 버튼과 선택 메모 칸이 있다. 결정은 `blocker_decisions`에 대상 sha256과 함께 남고 지워지지 않는다. "예"면 `held`가 풀리고 그 문제는 승인 버튼을 잠그지 않는다. "아니오"면 `held`로 남는다. 파일이 바뀌면 다시 묻는다. 잘못된 결정 값은 400, machine_check 문제에 대한 결정은 409 | 기계 | IC1(WS5a 경로 + WS6a e2e) |
| AC28 | 자동 더빙 변경은 `ConfirmationToken`이 있어야 한다. 없으면 스튜디오 요청 0회로 거절된다. 기본은 읽고 보고만 한다 | 기계 | IC2 |
| AC29 | 승인 화면이 최종 영상, 제목, 썸네일, 고정 댓글 문구, 검사 결과, 문제별 예/아니오 결정 기록을 한 화면에 보여 준다(스펙 59행, ApprovalBundle) | 기계 | IC1(WS6a e2e) |
| AC30 | 채널 발굴: 후보 채널이 근거(추천 채널 묶음 또는 검색어)와 함께 나오고, 이미 등록한 채널은 빠지며, 한 번 눌러 레퍼런스 채널로 등록된다. `search.list`는 소유자가 "발굴"을 누를 때만, 예상 비용을 보여 준 뒤, 하루 상한 안에서만 불린다 | 기계 | IC1(가짜 유튜브), IC3(실제 장부) |

vidoutliers 흡수 범위(스펙 158행):

| 기능 | 첫 버전 |
|---|---|
| 터진 영상 점수, 공통 패턴, 훅 | 넣음 |
| 폴더 | 넣음(IC1 결과로 미룰 수 있음, Q7) |
| 주제 추천, 편집 스타일 후보 | 넣음 |
| 채널 발굴(비슷한 채널 찾기) | 넣음(Q8, AC30) |
| 대본 작성 | 뺌(스펙 120행) |

---

## 8. Risks

| ID | 위험 | 대응 |
|---|---|---|
| R1 | 승인 전 공개가 일어난다 | 공개 전환은 `YouTubeWrite.setPrivacy`만 할 수 있고 `ApprovalToken`이 필요하다. lint가 `packages/youtube` 밖의 `googleapis` import와 `packages/publishing` 밖의 `youtube/write` import를 막는다. 작업자는 샌드박스 안이고 MCP 서버와 플러그인 없이 뜬다(4.5 규칙 7). `privacy_watch`가 15분마다 감시한다. AC8, AC20 |
| R2 | 스튜디오 자동화가 화면 변경으로 깨지거나, 스튜디오에서 공개로 바뀐다 | 결정적 스크립트 → 에이전트 브라우저 1회 → 소유자 순서. 스튜디오 동작도 `requireApproved`와 `ApprovalToken` 뒤에 있고 전후 `privacyStatus`를 읽는다. AC10b |
| R3 | 할당량 초과 | 장부로 미리 계산하고, 레퍼런스 수집에는 `search.list`를 쓰지 않는다. 채널 발굴의 `search.list`는 소유자 동작, 비용 미리 보기, 하루 상한(기본 5회) 뒤에만 부른다. AC14, AC30 |
| R4 | 재주문이 재업로드를 자주 만든다 | upload와 listing 분리, 역할 단위 조기 차단, 초안 확정 관문. 재업로드는 `delete_reupload` 확인 1회, 거절하면 앞 `done` 시도로 복원. AC7, AC10e, AC19 |
| R5 | 계약이 wave 1 중에 흔들린다 | 계약 변경은 5.2 절차로 W0a 담당자만, 변경 시 IC0 다시 돌림. C3, C12 `StudioDriver`는 스파이크 전까지 잠정으로 표시. W0b 스텁 카드로 일찍 계약을 써 본다 |
| R6 | 범위가 커진다(메타 레이어, 폴더, 스타일 후보) | 흡수 범위 표로 고정. IC1이 늦으면 AC12 패턴 부분과 폴더를 IC3 이후로 미룬다(Q7). 채널 발굴은 넣고(Q8, AC30) 대본은 뺀다 |
| R7 | `yt-dlp` 자막 수집의 약관 위험 | 자동 자막만, 영상 파일은 받지 않음, 채널당 요청 간격. 실패하면 "자막 없음" |
| R8 | 결과 품질이 bstack보다 못하다 | 카드별 프롬프트에 `YU/references/finish-standard.md` 행을 그대로 옮기고, 영상 브리프로 맥락을 이어 준다. AC18 |
| R9 | OAuth 앱이 Testing 상태라 갱신 토큰이 7일 뒤 만료된다. 감사를 받지 않았으면 API로 올린 영상이 비공개로 잠긴다 | 설정 단계(5.2)와 S3에서 확인한다(Q2 해결 방식). 만료 전 경보를 띄우고, 오케스트레이터가 `aside` 브라우저로 토큰을 다시 받는다. 앱 안 로그인 화면은 없다 |
| R13 | 소유자가 개인정보 문제에 "예"를 너무 쉽게 눌러 그런 내용이 비공개 업로드에 들어간다 | 영상은 비공개로만 올라가고, 승인 화면에 결정과 메모가 다시 보인다. 결정은 대상 sha256에 묶이고 지워지지 않는다. 승인 전 공개 0회(AC8). AC27, AC29 |
| R10 | 받은 자막이나 제목에 숨은 지시(프롬프트 주입) | 구분 표시 안 데이터로만 넣음, 작업자에 셸과 네트워크 없음. AC20 |
| R11 | Google이 Playwright 자동화를 감지해 로그인을 막는다 | 실제 Chrome 프로필, 화면 표시 모드, 사람 속도. 막히면 소유자에게 작업 문구 |
| R12 | 호출 수가 많아 소유자의 코딩 에이전트와 같은 구독 한도를 다 쓴다 | 주문 단위로 명목 16회, 최악 49회, 30회 경보, 60회 상한, 영상 누적 100회 경보(C11). 사용량 기록과 대기 상한(C5). 값은 Q9 |

### Pre-mortem (6개월 뒤 실패했다고 가정)

1. **승인 없이 공개됐다.** 원인 후보: 작업자가 샌드박스 밖 도구나 소유자 설정에 붙은 브라우저 MCP로 googleapis나 스튜디오를 불렀다. 막는 장치: MCP와 플러그인 차단, S7, AC20, `privacy_watch`(`revertToPrivate`), lint.
2. **같은 영상이 두 번 올라갔거나 고정 댓글이 두 번 달렸다.** 원인 후보: 재시작 뒤 `pending` 동작을 그냥 다시 실행했거나, 업로드 도중 끊겨 새로 올렸다. 막는 장치: C5 재시작 복구(재개 주소, 표시 태그), AC10c.
3. **병렬 개발이 통합에서 멈췄다.** 원인 후보: 카드 실행 형식과 도구 입출력이 계약에 없어 워크스트림마다 다르게 만들었다. 막는 장치: C8, C9, C13, 스텁 카드, 소유권 검사기, IC0.

### 테스트 계획

| 층 | 내용 |
|---|---|
| 단위 | 상태 기계 전환, 데이터 연결로 정하는 조기 차단, 입력 지문과 정규화(같은 입력 → 같은 sha256), 묶음 지문 계산, 열린 blocker 계산, 점수 나이 구간, 도구별 고정 입력, 카드 `machineChecks` |
| 통합 | IC1(엔진 + 스텁 + 가짜 유튜브), IC2(실제 카드 + 실제 작업자 + 가짜 유튜브 + 적대 시험) |
| e2e | 화면 Playwright 시험(가짜 서버), IC3 실제 채널 비공개 영상 |
| 관측 | SSE 이벤트 기록, `attempts.usage_json`, `publish_actions`, `quota_ledger`, `privacy_watch` 경보, `budget.alarm` |

---

## 9. Verification

1. IC0: `pnpm -r build`, Python 모델 import, 소유권 검사기, S7 MCP 차단 확인. W0b 완료 확인(IC1 전): 스텁 카드 16개 단위 시험.
2. IC1: 7장에서 IC1 표시된 AC 전부(AC1a-b, AC2, AC3, AC4, AC7, AC8, AC9, AC10c, AC10e, AC11, AC12 점수, AC13, AC14, AC17, AC19, AC27, AC29, AC30)를 시험 명령 하나로 돌린다. 가짜 유튜브 요청 기록을 결과물로 남긴다.
3. IC2: IC1 + AC5, AC6, AC10a(가짜 유튜브 재생기), AC10b, AC10d, AC15, AC16, AC20, AC21, AC22, AC23, AC24, AC25, AC26, AC28. AC7, AC10e는 실제 작업자로 다시 돌린다. 실제 작업자로 60초 녹화본이 `awaiting_approval`까지 가는 시간과 주문당 호출 수를 기록한다. 녹화본 3개 이상으로 bstack 결과와 리뷰 행 통과율을 함께 남긴다(11장 Follow-ups의 실험 판단 자료).
4. IC3 절차 (실제 유튜브, 비공개만):
   - bstack 플러그인을 끈다. 채널 상태 스냅숏을 남긴다.
   - 소유자의 2026-11-12 유튜브 녹화본(설정 단계 5번에서 찾은 파일)으로 주문하고, `awaiting_approval`까지 손대지 않는다. 결정이 필요한 문제가 나오면 소유자가 예/아니오로 답한다.
   - 비공개 업로드 뒤 승인 화면에서 멈춘다. 소유자는 묶음을 보지만 **승인을 누르지 않는다.** 영상은 비공개로 남는다.
   - AC8(공개 전환 0회), AC14와 AC30 장부를 확인한다.
   - 다시 스냅숏을 남기고 앞뒤 차이가 모두 `publish_actions`에 있는지 본다(AC1c).
   - 소유자가 비공개 영상으로 AC18 품질을 판정하고, AC12 패턴을 판정한다(Q7로 미뤘으면 뒤로).
   - **실제 유튜브로 확인하지 않는 기준**: AC10a(승인 뒤 공개, 고정 댓글, 최종 화면, 관련 영상, 쇼츠 공개의 readback), AC10b(스튜디오 실패 대체), AC28(자동 더빙 변경), AC8의 승인 뒤 공개 경로. 모두 IC2의 가짜 유튜브 재생기로만 확인한다. 실제 첫 공개는 앱을 쓰는 첫 실제 게시에서 소유자가 승인할 때 일어난다.

---

## 10. Open Questions (소유자 결정)

Q1-Q9는 모두 2026-11-14 소유자 결정으로 닫혔다. 답은 12장 "소유자 결정 2026-11-14" 표에 있다. 본문의 Q 번호는 그 표를 가리키는 꼬리표로 남겨 둔다.

소유자에게 남은 질문은 없다. 아래는 결정이 아니라 실행 중에 재서 적을 값이다.

| 항목 | 언제 | 무엇을 |
|---|---|---|
| OAuth 앱 게시 상태와 감사 여부 | 설정 단계(5.2), S3 | Testing이면 R9(7일 만료)를 알려진 위험으로 두고, 감사가 없으면 공개 전환 실패 가능성을 R9에 적는다 |
| `search.list`, `channelSections.list` 단위 비용 | S5 (wave 1) | 채널 발굴의 비용 미리 보기와 하루 상한 기본값(5회)을 맞춘다 |
| AC12 패턴 부분과 폴더 미루기 | IC1 | IC1이 늦으면 IC3 이후로 미룬다(Q7 기본값) |
| 호출 예산 30/60/100 | IC2 | 실제 호출 수로 조정한다(Q9 기본값) |
| 작업 기록 노트의 정확한 경로 | WS4c `wrapup` 시작 때 | 오케스트레이터가 Ataraxia 볼트의 프로젝트 노트 안에서 정한다(Q4) |

`.omc/plans/open-questions.md`에는 이번 개정에서 적지 않았다(계획 파일 외 수정 금지 지시). 실행을 시작할 때 위 표를 옮긴다.

---

## 11. ADR

- **Decision**: TS 서버 + Python 미디어 도구(A1) 위에, 앱 안의 카드 DAG 스케줄러와 카드당 일회성 CLI 실행(B1)을 둔다. 카드는 16개(결정적 `assemble`이 프록시를 만들어 bstack의 "프록시 먼저, 최종 렌더 한 번"을 따름), 관문 노드는 2개(초안 확정, 승인)다. 보드는 순서 연결 22개를 그리고, 다시 돌지는 C11 `inputs`의 데이터 연결 37개와 입력 지문으로 정한다. 공개로 가는 모든 길은 `PublishGuard`와 `ApprovalToken`을 지나고, 엔진은 `PublishingPort`(C8, 넘김마다 주인 하나)로만 게시 모듈에 닿는다. 작업자 CLI는 네트워크, 비밀값, MCP 서버가 막힌 샌드박스에서 돈다. 에이전트 브라우저 대체는 앱이 가진 Playwright 페이지에서 한 번 호출로 받은 동작 목록을 앱이 검사해 실행한다(C12, S4 전까지 잠정). 합격 기준은 34행(AC1-AC30)이다. 앱은 혼자 쓰는 로컬 앱이라 로그인과 계정이 없고, 코드는 볼트와 분리된 새 비공개 GitHub 저장소에 둔다. 병렬 개발은 wave 0a에서 얼린 계약 C1-C13(C3, C12 `StudioDriver`는 스파이크 전까지 잠정)과 디렉터리 소유권으로 나누고, 계약 변경은 5.2 절차로만 한다.
- **Drivers**: 병렬 개발 속도와 충돌 방지, 게시 안전성의 자동 증명, 도구 생태계 적합성(2장).
- **Alternatives considered**: A2 Python 단일 스택(차이 작음, 서버-화면 타입 생성 이점으로 A1), A3 Electron(기각), B2 영상당 오래 사는 세션(맥락 연속성은 낫지만 카드 규칙과 부분 재실행을 코드로 증명할 수 없음), B3 외부 워크플로 엔진(기각).
- **Why chosen**: 스펙의 카드 규칙(49행), 부분 재실행(47행), 승인 전 공개 0회를 시험으로 증명할 수 있는 것은 B1뿐이다. B2의 강점은 영상 브리프와 단일 종합 검토로 가져왔다. 업로드와 목록 반영을 나누고 역할 단위 조기 차단을 넣어 재업로드를 줄였다.
- **Consequences**: 호출 수가 bstack보다 많다(주문당 명목 16회, 최악 49회). 카드 사이 판단 연속성이 브리프 품질에 기댄다. 샌드박스 일부(키체인, Claude 도구, Codex 웹 검색, MCP 차단 옵션)는 S1, S7 전까지 검증되지 않았다. 초안 확정 관문 때문에 업로드가 최대 120분(기본값) 늦어진다. 개인정보, 인증, 정책 문제는 업로드 전에 소유자의 예/아니오 결정을 받는다. "예"면 비공개 업로드가 이어지고 그 결정이 승인 버튼에도 쓰인다. 이는 스펙 게시 규칙 4를 2026-11-14 소유자 결정으로 완화한 것이다. 기계 검사 실패는 여전히 승인을 잠근다. 결정을 기다리는 동안은 비공개 업로드가 멈추므로, 결정이 필요한 문제가 있을 때만 스펙 규칙 1과 어긋난다(Q6). IC3는 비공개까지만 돌아서 실제 유튜브에서의 공개 경로(AC10a 등)는 가짜 재생기로만 확인된 채 첫 실제 게시를 맞는다. 엔진이 순서 연결과 데이터 연결 두 그래프를 다뤄야 한다. `delete_reupload`를 거절하면 엔진이 재주문 전 `done` 시도로 되돌려야 하므로 시도 기록을 지우지 않고 남긴다.
- **Follow-ups**:
  - S1-S7 결과를 `contracts/spikes/`에 남기고 5.2 절차로 계약 반영. IC1이 늦으면 AC12 패턴 부분과 폴더를 미룸(Q7). IC2에서 실제 호출 수로 예산 값 조정(Q9). 실행을 시작할 때 10장의 측정 항목 표를 `.omc/plans/open-questions.md`로 옮긴다. API 키 어댑터는 첫 버전 뒤.
  - **Architect 반대안(3차)과 종합안**: 반대안은 "카드마다 새 CLI를 띄우면 `cut`, `captions`, `motion`처럼 같은 영상 판단을 이어 가야 하는 카드에서 맥락이 끊겨 품질이 bstack보다 떨어질 수 있다. 이어 쓰는 세션 하나가 낫다"였다. 결정: **지금은 카드마다 따로 부르는 방식을 유지한다.** 카드 규칙, 부분 재실행, 승인 전 공개 0회를 시험으로 증명하는 쪽이 먼저이기 때문이다.
  - **실험(IC2 뒤, 조건부)**: `cut`, `captions`, `motion` 세 카드만 이어 쓰는 세션 하나(CLI의 세션 이어 가기)로 돌리는 어댑터 옵션을 시험한다. 카드 경계, 결과물 계약, 검증, 입력 지문은 그대로 둔다. **시작 조건(측정)**: IC2에서 같은 60초 녹화본으로 bstack과 비교해 (a) 세 카드의 `review` 미디어 행 통과율이 bstack 결과보다 낮거나, (b) 소유자가 세 카드 결과를 bstack 결과보다 낫다고 보지 않을 때(AC18 기준을 IC2 결과물에 미리 적용). 둘 다 아니면 실험하지 않는다. 실험을 해도 IC3 전에 AC1-AC30이 그대로 통과해야 채택한다. **측정의 한계**: (a)는 같은 `review` 카드가 bstack 결과와 앱 결과를 함께 채점하므로 채점자 치우침이 양쪽에 같게 들어가고, 60초 녹화본 한 개는 잡음이 크다. 그래서 녹화본 3개 이상으로 비교한 뒤에 판단하고, (b) 소유자 판단을 함께 본다.

---

## 12. Changelog (2차 개정)

| 지적 | 처리 |
|---|---|
| A1 업로드가 초안 검토보다 먼저 | 초안 확정 관문(시간 지나면 자동으로 열림)을 render 앞에 둠. 3장, 4.2, 4.5 규칙 4, AC19, Q5 |
| A2 여러 카드가 같은 `edl.json`을 고침 | EDL 조각 4개 + `render`가 `edl-resolved` 생성, `owner_edits` 표(C2, C4). 조기 차단(C5) |
| A3 / Critic C1 IC1이 wave 1에서 통과 불가 | W0가 카드 15개 스텁 `run.ts`를 냄(fake 어댑터, `STUDIO_TOOLS`). IC1은 엔진 + 스텁 + 실제 WS3 도구 |
| A4 / Critic C2 계약 누락 | C8 카드 실행 함수, C9 도구 입출력, C10 `verify-verdict/1`, C11 카드 목록, C12 외부 연결 인터페이스, C4에 표별 쓰는 쪽 |
| A5 마스터 타임라인 전사 주인 없음 | `cut`이 거친 전사와 마스터 전사를 만들고 `transcript`는 교정만(`YU/references/run-gates.md:35`) |
| A6 / Critic C4 승인 관문 외 공개 경로 | `ApprovalToken` 필수 StudioDriver, 작업자 샌드박스와 읽기 금지, 별도 사용자 대체안, `privacy_watch`, lint, AC20, S7. 검증 안 된 부분은 그대로 적음 |
| A7 일회성 CLI 실행 문제 | 렌더는 `run.ts`가, 시간 초과 시 프로세스 그룹 종료, 사용량 제한 대기는 시도 수 제외 + 6시간 상한, 재시작 복구(C5) |
| A8 소유권 경계 | 확장 지점 C13을 W0가 얼림. `cards/{upload,listing,publish}`는 WS5 |
| A9 WS4 병목 | WS4a, WS4b, WS4c로 나눔 |
| A10 범위 결정이 늦음 | IC1에서 AC12와 폴더 결정(Q7) |
| Architect 반대안과 종합안 | B2를 진짜 반대안으로 다시 씀. 결정적 카드는 기계 검증만, `review`는 단일 종합 판단, 영상 브리프, 호출 예산(C11, AC21, R12) |
| Architect 열린 가정 | 점수를 같은 나이 구간끼리 비교, 쇼츠 정의(3장), S3에 Testing 토큰 만료, AC13과 AC15를 S5에 묶음 |
| Critic C3 제목, 썸네일만 바꿔도 재업로드 | `upload`와 `listing` 분리, `render`는 `review.media_verdict`만 받음. 4.5 규칙 3 표, AC10e |
| Critic C5 정책 관문 약화 | 개인정보, 인증, 정책 blocker는 업로드도 막음(C6, AC10d). 인용은 `upload-policy.md:114`가 아니라 `:112`(실제 문장 위치). 스펙 규칙 1과의 충돌은 Q6 |
| Critic C6 메타 레이어 범위 누락 | 주제 추천, 편집 스타일 후보 추가(WS7, AC16), vidoutliers 흡수 범위 표. 채널 발굴 제외는 Q8 |
| Critic C7 ADR 없음 | 11장 추가 |
| Critic C8 번역 썸네일 업로드 누락 | WS5 스튜디오 작업에 추가. 인용은 `studio-session.md:35`가 아니라 `:44`(번역 썸네일), `:45`는 테스트 및 비교 |
| Critic C9 지문 누락 항목 | B/C 썸네일, 번역 썸네일, 현지화, 자막 트랙, 쇼츠 메타데이터, 스튜디오 계획 추가(C6, AC9) |
| Critic C10 불일치 | AC11과 WS7을 60초로 맞춤. AC6은 각 카드 자기 `defaults_taken`. AC1(c)는 bstack을 끄고 앞뒤 스냅숏 비교 |
| Critic C11 A2 허수아비 | A2 장단점을 정직하게 다시 씀(Playwright Python 바인딩, HyperFrames 별도 프로세스) |
| Critic C12 빠진 위험 | R9 토큰 7일 만료, R10 프롬프트 주입, R11 Playwright 감지 추가 |
| Critic C13 인용 오류 | 6장 10행을 `finish-standard.md:220`으로 고침 |
| Critic C14 승인 묶음 주인 둘 | WS5 단독(C6) |
| 기타 | 카드 수 표기를 13개에서 15개로 고침. 6장 2행 인용을 `YU/SKILL.md:40`(run-state)으로 고침 |

거절한 지적은 없다. 다만 C5와 C8은 지적 내용은 받되 인용 줄 번호를 실제 파일 기준으로 바꿨다.

### 3차 개정

| 지적 | 처리 |
|---|---|
| X1 프록시가 review 뒤에 나옴 | 결정적 카드 `assemble` 추가(WS4a, 호출 0회). 조각 4개와 선택을 `edl.resolved`로 합치고 960px 프록시를 만든다. `review`는 프록시와 텍스트를 보고, `render`는 관문 뒤 최종 렌더 한 번, 기계값은 프록시와 같아야 함(`YU/references/run-gates.md:49-54`). 카드 16개, 노드 18개, 순서 연결 22개(4.2, C2, C11, 6장 12행) |
| X2 blocker 해제 길 없음 | 열린 blocker는 최근 시도에서만 계산(C4, C5). `blocker_overrides` 표, `POST /blockers/:id/override`(빈 이유 400), SSE `blocker.resolved`, 해제는 파일 sha256에 묶임(C6, C7). AC27. C6 근거를 정책(bstack과 같음)과 개인정보, 인증(bstack보다 엄한 기본값)으로 나눔, Q6 |
| X3 MCP 서버로 새는 길 | 작업자를 빈 MCP 설정, 사용자 설정 출처 없음, 플러그인 없음으로 띄움(C3, 4.5 규칙 7). S7에서 MCP나 브라우저 도구가 보이면 IC0 실패. AC20에 MCP 항목 |
| X4 스펙 합격 기준 5개 누락 | AC22 자막 후보, AC23 모션 후보, AC24 오디오 목표(`finish-standard.md:49`), AC25 컷 타임라인, AC26 소유자 기본값. C4에 `candidates`, `owner_defaults`. AC 32행 |
| X5 재실행 표와 그래프 불일치 | C11에 `inputs` 열, 데이터 연결 37개(4.2에 목록, 보드의 "데이터 보기"). 다시 돌지는 데이터 연결로(C5). 규칙 3 표를 8행으로(cut, audio, motion, 선택 2종 추가, shorts 메타데이터, publish). C1에 정규화와 입력 지문(선택 슬롯 포함) |
| Y1 fake 어댑터, 도구 모드 순환 | fake 어댑터를 W0b `packages/workers-fake/`로. 스텁 단위 시험은 `fixture`, IC1은 `real` |
| Y2 wave 0 과대 | W0a(계약, IC0 관문)와 W0b(스텁, 가짜, wave 1과 동시, IC1 전 완료)로 나눔. S4는 WS5a, S5는 WS7a, S6은 WS4b. C3, C12 `StudioDriver` 잠정, 계약 변경 절차(5.2) |
| Y3 쓰기 경로 주인 | selections, owner_edits, settings 경로를 WS1로(C4, C7). `packages/youtube` 신설, lint 규칙(4.4) |
| Y4 업로드 재시작 | `resumable_uri`, `sx-<id>` 표시 태그, 업로드 목록 검색(C4, C5). AC10c |
| Y5 호출 예산 | 주문 단위, 최악 49회, 30회 경보, 60회 상한, 영상 누적 100회 경보(C11, AC21, R12, Q9) |
| Y6 초안 관문 정의 | 소유자 활동은 쓰기 경로 5개만, 타이머 시작과 멈춤, 관문 뒤 변경은 매번 확인(3장, 4.5 규칙 4, AC19) |
| Y7 자동 더빙 확인 | `StudioDriver.run`에 `ConfirmationToken` 선택 인자(C12), 3장, AC28 |
| Y8 AC20 측정 방법 | 기록용 프록시와 `pf` 기록, 호스트 3종 연결 수 0, MCP 도구 0개 |
| Y9 privacy_watch 토큰 | `revertToPrivate`(토큰 없음, 비공개 쪽만)(C12, 4.5 규칙 7) |
| Y10 a, b 나눔 정의 | WS5a/5b, WS6a/6b, WS7a/7b 각각 행으로(5.1). AC15를 IC2로 |
| Y11 쇼츠 기본 개수 | 기본 3개(`YU/SKILL.md:47`)(3장, C11) |
| Architect 반대안(이어 쓰는 세션) | 지금은 카드마다 따로 부름 유지. IC2 뒤 측정 조건이 맞을 때만 `cut`, `captions`, `motion` 공유 세션 실험(11장 Follow-ups) |

거절한 지적은 없다.

### iteration 3 review, merged at approval (3차 검토 반영, 승인 시 병합)

| 지적 | 처리 |
|---|---|
| K1 "순서 바꾸기" 오역 | 스펙 94행, 97행대로 "다시 주문"으로 고침. 모션은 `segments`로 구간 다시 주문(C2, C7), 컷 타임라인은 되살리기와 구간 다시 주문만(4.2, C4 `owner_edits`). WS6b, AC23, AC25에서 순서 바꾸기 삭제 |
| K2 승인 화면 기준 없음 | AC29 추가(최종 영상, 제목, 썸네일, 고정 댓글, 검사 결과, 해제 기록). C6 ApprovalBundle, WS6a e2e, IC1 |
| K3 진단이 기본값에 안 들어감 | `owner_defaults`에 `source`(selection/diagnosis) 열, `diagnosis_findings` 표(WS7a), AC26에 진단 출처 |
| K4 재실행 표 누락 | 규칙 3 표를 12행으로(transcript, review, shorts, wrapup 추가). 받지 않는 재주문 6개는 409. 카드 16개 속성 시험(4.5, AC7) |
| K5 `pf`가 작업자 연결을 가려내지 못함 | 전용 OS 사용자 `studio-worker` + `pf` `user` 기록 규칙, 아니면 기록용 프록시만 허용(AC20) |
| K6 AC11과 WS7a의 IC 불일치 | 둘 다 IC1. 9장 IC2 목록에서 AC11 삭제 |
| K7 Q6 서술 | 정책 범위도 스펙 규칙 1 글자와 어긋난다고 C6, Q6, ADR에 명시 |
| K8 6장 10행 인용 | `finish-standard.md` 전체(`:3`)와 `qc-checklist.md`로 고침(파일 확인) |
| R1 에이전트 브라우저 대체 계약 없음(막는 지적) | C12 대체 조항: 앱 소유 Playwright 페이지, `page.route` 주소 차단, C3로 한 번 호출해 동작 목록, 앱이 검사 후 실행, 공개 상태 재확인, 소유자 CLI 브라우저 도구 금지. 3장, C3. 호출 예산 그대로 |
| R2 review, shorts 재실행 비용 | `media_verdict` 바이트 그대로 복사, 썸네일 판정은 `text_verdict`, 쇼츠 구간 재사용(C11). AC7, AC10e를 IC2에서도 |
| R3 `delete_reupload` 거절 동작 없음 | 앞 `done` 시도 복원, 재주문 `discarded`, 지문 원래대로(C5, AC10e) |
| R4 엔진과 게시 모듈 경계 | `PublishingPort`(C8), 넘김 표(주인 하나씩), C4 `confirmations`, `approvals` |
| R5 가짜 서버 주인, SSE 형식 | `packages/fake-server/`는 W0b(4.4, 5.1). SSE 12종 스키마와 공통 머리(C7) |
| R6 인증 blocker가 묶이는 대상 | C1 `hard_blockers.target`(역할, sha256), 해제는 `target.sha256`에 묶임(C4, C6) |
| R7 비교 측정의 한계 | 같은 `review`가 양쪽을 채점, 녹화본 3개 이상(9장, 11장 Follow-ups) |

거절한 지적은 없다. R1은 단계마다 부르는 루프 대신 한 번 호출로 받은 동작 목록으로 정해 호출 예산(최악 49회, 상한 60회)을 그대로 두었고, S4 결과에 따라 5.2 절차로 바꿀 수 있다.

**합의**: Architect "sound with changes"(막는 지적 R1 병합), Critic "APPROVE WITH IMPROVEMENTS". 5회 중 3회차에 합의.

### 소유자 결정 2026-11-14

계획 승인과 함께 소유자가 10장 질문에 답했다. 아래 표대로 본문을 고쳤다.

| 결정 | 처리 |
|---|---|
| 1. 상태 | 머리말 상태를 `approved (2026-11-14)`로 |
| 2. 문제별 예/아니오 결정(Q6) | 개인정보, 인증, 정책 문제는 비공개 업로드를 무조건 멈추지 않는다. 업로드 전에 알림과 문제마다 예/아니오 질문(선택 메모)을 띄우고, "예"면 진행하고 기록, "아니오"면 카드가 `held`. 보드와 승인 화면 둘 다에 한 번 클릭 버튼. `blocker_overrides`(이유 + sha256) → `blocker_decisions`(결정, 메모, sha256, 지우지 않음, 최신 행이 유효). `POST /blockers/:id/override` → `POST /blockers/:id/decision`(잘못된 값 400, machine_check 409). SSE `blocker.resolved` → `blocker.decided`(이벤트 수 12개 그대로). C1, C4, C5, C6, C7, WS5a, WS6a, AC10d, AC27, AC29, R13. 스펙 게시 규칙 4는 이 결정으로 완화했고, 기계 검사 실패는 여전히 승인을 잠근다(C6) |
| 3. 로그인 없음, 혼자 쓰는 앱 | 앱에 로그인, 계정, 인증 단계가 없다. 작업자는 소유자가 이미 로그인해 둔 `claude`, `codex` CLI. 외부 자격 증명은 설정 단계(5.2)에서 오케스트레이터가 `aside` 브라우저로 한 번 받는다. 원칙 5, 1장, 3장, C7, C12, 4.5 규칙 7, R9 |
| 4. IC3 녹화본과 비공개만(Q3) | 소유자의 2026-11-12 유튜브 녹화본(Google Drive, CleanShot 폴더 먼저 확인). IC3는 공개로 바꾸지 않고 비공개 업로드와 승인 화면까지만. AC10a는 IC2(가짜 재생기)로 옮김. AC10a, AC10b, AC28, AC8 승인 뒤 경로는 실제 유튜브로 확인하지 않음(7장, 9장) |
| 5. 작업 기록 위치(Q4) | Ataraxia 볼트의 프로젝트 노트. 정확한 경로는 오케스트레이터가 정함(3장) |
| 6. 채널 발굴 넣음(Q8) | WS7a에 추가. `channel_suggestions` 표(C4), `POST /insight/discover`, `GET /insight/channel-suggestions`, `POST /insight/channel-suggestions/:id/register`(C7), 3장 행, S5 단위 비용, AC30, AC14 수정, R3, R6, 흡수 범위 표 |
| 7. 작업 기본값 채택(Q1, Q5, Q7, Q9) | M3 상시 켜 둠. 초안 확정 기본 120분. IC1이 늦으면 AC12 패턴과 폴더를 IC3 이후로. 호출 예산 30/60/100(IC2 실측으로 조정) |
| 8. 코드 저장소 | 볼트와 분리된 새 비공개 GitHub 저장소(설정 단계 1번) |
| 9. OAuth 게시 상태(Q2) | 설정 단계에서 Testing/Production과 감사 여부를 확인해 S3에 적는다. Testing이면 7일 만료를 알려진 위험 R9로 둔다 |

10장은 측정 항목 표만 남겼다. 합격 기준은 34행(AC1-AC30, 기계 32, 일부 소유자 1, 소유자 1). 계약 13개, 워크스트림 14개, 카드 DAG와 재실행 표 12행은 그대로다.
