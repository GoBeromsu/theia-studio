# 다른 편집기에서 배운 것 (2026-12-03)

직접 읽은 것과 읽지 못한 것을 구분한다. 코드는 가져오지 않았고 구조와 값만 참고했다. Editroom은 MIT(Copyright (c) 2026 Wonder Assembly LLC), Recordly는 AGPL-3.0이라 아이디어만 다시 구현했다.

## 결정적으로 동작하게 만드는 방법

| 도구 | 제어 방식 | 우리가 가져온 것 |
| --- | --- | --- |
| [Editroom](https://github.com/robbietilton/Editroom) | 순수 편집 함수 위에 MCP 도구 44개. 에이전트는 숨은 초안에서 작업하고 결과는 실행 취소 한 단계로 들어온다. 도구마다 읽기 전용·파괴적 표시가 있다. | 명령 18종(`contracts/editor-commands.ts`), 도구 11개와 MCP(`/mcp`), 초안에서만 쓰기, 읽기 전용 표시 |
| Premiere Pro UXP | 편집은 액션 객체로 만들고 `executeTransaction`으로 묶어 실행 취소 한 단계가 된다. | 명령 묶음은 전부 적용되거나 전부 거부된다 |
| LosslessCut | `POST /api/action/:name`으로 메뉴 동작을 그대로 부른다. | `POST /editor/tools/:name`, `pnpm cutroom call` |
| auto-editor, OpenTimelineIO | 정수 프레임과 유리수 시간 기준, 다른 편집기로 내보내는 중립 형식 | OTIO와 EDL 내보내기 |
| CleanShot X 5.0.1 | 편집기를 밖에서 조종할 방법이 없다. URL 스킴은 캡처용뿐이고 AppleScript, App Intents, CLI가 없다. | 제어 방식은 배울 것이 없었다. 기능 목록과 `B`, `⌘B` 단축키만 참고했다 |

조사한 API 어디에도 미리 해 보기가 없었다. 그래서 `apply_commands`에 `dry_run`을 넣었다. 오류는 `code`, `path`, `hint`로 돌려주고 `hint`에 고치는 방법을 적는다. 쓰기에는 `expected_revision`이 필요하다.

## 빠져 있던 기능

| 기능 | 근거 | 상태 |
| --- | --- | --- |
| 클립별 볼륨·페이드·음소거 | Editroom `set_audio` | 구현. 미리듣기와 내보내기가 같은 계산을 쓴다 |
| 내보내기 음량 맞춤 | Editroom `Loudness.swift`, YouTube 기준 −14 LUFS | 구현 |
| Q/W 리플 트림, ↑/↓ 편집점 이동 | Editroom, Recordly, Premiere | 구현 |
| J/K/L 셔틀 | Premiere 관례 | 구현. 뒤로 가기는 프레임 단위 이동이라 소리가 없다 |
| 마커 | Editroom, Premiere `M` | 구현. 클립 원본 시간에 붙어 컷을 따라간다 |
| 다시 지정할 수 있는 단축키 | Editroom `Shortcuts.swift` | 구현 |
| 무음으로 자막 다시 나누기 | Recordly `silence.ts` | 안 함 |
| 움직이는 확대, 단어별 자막, 음악 트랙과 더킹 | Editroom, CleanShot | 안 함 |
| 재생 속도, 전환 효과 | Editroom | 안 함 |

## 담당 에이전트

역할 파일 구조는 oh-my-claudecode의 `agents/*.md`(Role, Success criteria, Constraints)와 Editroom의 Magic 지시문을 따랐다. 역할마다 쓸 수 있는 명령이 코드로 제한된다. 모델에는 `c1`, `cap1` 같은 별칭만 보이고 실제 id, 파일 이름, 제목은 보내지 않는다.

## 확인하지 못한 것

- Premiere의 Space, J/K/L, Q/W는 현재 Adobe 단축키 페이지에 없어 널리 알려진 관례로 넣었다.
- CapCut 단축키는 공식 목록을 찾지 못했다. `Ctrl+B` 분할만 capcut.com에서 확인했다.
- DaVinci Resolve는 11 버전 단축키 문서만 열 수 있었다.
- 내보낸 OTIO를 Resolve나 Premiere에서 열어 보지 않았다.

조작법은 [컷 작업대](cutroom-workbench.md), 도구는 [도구 세트](cutroom-tools.md), 화면 규칙은 [디자인 시스템](cutroom-design-system.md)에 있다.

## 3차에서 더 배운 것 (2026-12-03)

| 출처 | 배운 것 | 반영 |
| --- | --- | --- |
| Editroom 사이트와 `Magic/` 소스 | 에이전트마다 이름표가 붙은 커서가 실제 컨트롤을 움직인다. 이름표에는 지금 하는 편집의 이름이 뜬다. 끝나면 멈춘 자리에서 12초 머문다. | 타임라인 위 에이전트 커서. Editroom 앱은 한 번에 하나씩 보여 주지만 여기서는 여러 담당이 동시에 움직인다. |
| Editroom 설정 | 요청마다 모델과 추론 강도를 고른다. | 역할별 연결·모델·추론 배정, 실행할 때 한 번만 바꾸기 |
| filmcraft (MIT/Apache) | 명령 레지스트리 하나가 화면, CLI, MCP를 함께 움직인다. 더킹은 키프레임으로 계산한다. | 이미 같은 구조라 유지. 더킹은 FFmpeg 사이드체인으로 구현 |
| ffmpeg-skill (MIT) | 깊이가 정확한 더킹 그래프와 FFmpeg 끝부분 버그 우회 | 음악 믹스에 사용 (−12 dB) |
| autoclip (MIT), supoclip (비상업, 아이디어만) | 문장 경계로만 자르기, 점수 계산, 1/3 넘게 겹치면 제외, 모델 답을 후보 id로 검증 | 쇼츠 후보 계산과 쇼츠 담당 |
| hyperframes (Apache) | 모션 템플릿을 변수 있는 결정적 함수로 둔다. | 그래픽 종류 7개 × 스타일 3개 |
| shadcn/ui, Tailwind v4 | 토큰 위에 얹는 컴포넌트 키트 | `apps/web/src/editor/ui` |

Google Drive는 API를 쓰지 않는다. 이 Mac에 설치된 Drive 데스크톱 폴더로 복사하고, 동기화는 Drive 앱이 한다.
