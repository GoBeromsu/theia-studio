# 도구 품질 점검

"도구가 잘 만들어졌는지 어디서 확인하나?"에 대한 답은 한 곳이다. `pnpm theia tools check`가 등록된 도구 전부를 네 가지 묶음으로 채점해 도구별 성적표를 낸다. `pnpm test`도 같은 점검을 돌리고 `fail`이 하나라도 있으면 실패한다.

다른 점검과 겹치지 않는다.

| 확인하려는 것 | 쓸 것 |
|---|---|
| 도구 자체의 품질 | `pnpm theia tools check` (이 문서) |
| 이 컴퓨터가 쓸 준비가 됐는지 | `pnpm theia doctor` |
| 만든 편집이 괜찮은지 | `review_edit` |
| 도구 하나의 세부 동작 | `apps/server/test/`의 도구별 테스트 |

## 실행

```sh
pnpm theia tools check                       # 성적표(표 + 문제 목록)
pnpm theia tools check --json                # 같은 내용을 JSON으로
pnpm theia tools check --tool create_short   # 도구 하나만
pnpm theia tools check --skip-models         # 음성 모델, auto-editor, DeepFilterNet이 필요한 도구는 부르지 않고 건너뜀 (CI)
```

종료 코드는 `fail`이 없으면 0, 있으면 1, 사용법이 틀렸으면 2다.

**서버가 필요 없다.** 점검은 같은 프로세스 안에서 도구 등록표(`apps/server/src/editor/tools.ts`)를 임시 데이터 폴더 위에 새로 만들어 부른다. 실행 중인 에디터, 포트(5173, 4317 등), 실제 `~/StudioData`를 건드리지 않는다. 대신 FFmpeg로 만든 합성 프로젝트(12초 영상 + 소리, 자막 2개, 소리만 있는 파일 1개)를 쓰므로 FFmpeg가 있어야 동작 점검이 돈다. 없으면 계약, 안전, 연결 점검만 하고 동작은 `skipped`로 표시한다. 모델, 네트워크, 업로드는 쓰지 않는다. 임시 폴더는 끝나면 지운다.

구현은 `apps/server/src/editor/tool-check.ts`(규칙과 점검), `tool-check-cli.ts`(명령행), `tool-check.allowlist.json`(예외), 테스트는 `apps/server/test/tool-check.test.ts`다. 정책 숫자(길이, 지연 예산, 결과 크기)는 `tool-check.ts` 맨 위 표에 있다.

## 무엇을 보나

결과는 도구마다 `contract`, `behaviour`, `safety`, `coverage` 네 칸과 전체 상태(`pass`, `warn`, `fail`)다. 동작 칸은 필요한 것이 이 컴퓨터에 없으면 `skip`이다. `fail`은 테스트를 막고 `warn`은 보고만 한다.

### contract (정의)

- 이름은 `snake_case` 동사_명사다(`list_projects`). 첫 단어는 알려진 동사여야 한다(없으면 warn).
- `title`(한국어, 40자 이하)이 있다.
- `description`이 있고 900자 이하다(1500자 넘으면 fail). 무엇을 돌려주는지, 읽기만 하는지 무엇을 바꾸는지 적는다(없으면 warn). `*_ms`, `*_db`, `*_lufs` 인자는 단위를 설명에 적는다(없으면 warn).
- 입력 스키마는 `type: object`이고 `additionalProperties: false`다. 모든 속성에 타입과 설명이 있다(최상위 속성은 fail, 중첩 속성은 warn).
- 숫자 속성에는 `minimum`과 `maximum`이 있다(둘 다 없으면 fail, 하나만 있으면 warn). `*_id` 문자열에는 `maxLength`나 `pattern`이 있다(fail). 다른 문자열과 배열의 길이 제한은 warn이다. 모양이 없는 자유 객체는 warn이다.
- `readOnly`와 `destructive` 표시가 실제와 맞는다.
  - 둘이 함께 true면 fail. 이름이 `delete_`, `restore_` 등으로 시작하는데 `destructive`가 false면 warn.
  - **`readOnly`인 도구는 부른 앞뒤로 임시 데이터 폴더 전체의 파일 해시가 같아야 한다**(바이트 단위). 다르면 fail.
  - `destructive: false`인 도구가 이미 있던 프로젝트 파일을 고쳐 쓰면 fail.

### behaviour (동작 스모크)

도구마다 최소 입력(`RECIPES`)으로 합성 프로젝트에 대해 부른다.

- 올바른 호출은 성공하거나, 문서에 있는 `ToolError` 코드로만 실패한다. 500번대나 문서에 없는 코드는 fail. 최소 입력이 거절당하면 warn이다.
- 틀린 호출 네 가지가 모두 4xx로 거절되고, 오류에 `code`, `path`, `hint`가 있다. 필수 값 빠짐, 잘못된 타입, 없는 id, 정의하지 않은 키. 거절된 호출은 아무것도 쓰지 않아야 한다(해시로 확인).
- 결과는 JSON 객체이고 256 KB 이하다(`get_project`, `list_commands` 등은 예외 표). 홈 폴더나 임시 폴더의 절대 경로가 없다.
- 지연은 3번 불러 p50을 잰다. 기본 예산은 2초이고 느린 도구는 `SLOW_TOOLS` 표에 예산을 따로 둔다. 예산 초과는 warn, 5배 초과는 fail이다. (같은 입력을 되풀이하므로 캐시가 있는 도구는 더 빠르게 나온다.)
- 음성 모델, 얼굴 감지기, auto-editor, Drive, DeepFilterNet이 없어서 생기는 오류(`SKIP_CODES`)는 `skipped: <이유>`로 표시하고 실패로 세지 않는다.

### safety (안전)

- 게시, 업로드 도구는 등록표에 있으면 안 된다. 게시 경로는 사람만 쓴다. `local-guard.ts`가 `x-studio-client: agent`로 `/editor/publish`와 썸네일 게시 경로를 막는 것을 점검이 직접 확인한다(`owner_only`). 에이전트 신분으로 `/editor/tools`는 열려 있고, 헤더 없는 쓰기는 막혀 있는지도 본다.
- 도구 모듈이 게시, 제공자 모델, 소유자 확인 창 모듈(`FORBIDDEN_IMPORTS`)을 가져오면 안 된다.
- 삭제 도구는 `destructive: true`여야 하고 `dry_run`이나 되돌리는 방법이 있어야 한다.
- 설명에 제공자(모델)가 나오는데 호출하지 않는다는 말이 없으면 warn이다.
- 도구 정의와 결과에 비밀처럼 보이는 문자열(API 키, 토큰, 비공개 키 등)이 없다.

### coverage (연결)

- 도구 이름이 테스트 파일 한 곳 이상에 따옴표로 나온다.
- 도구 이름이 문서 한 곳 이상에 백틱으로 나온다(`docs/`와 README).
- 스킬의 모든 단계가 등록된 도구를 가리킨다.
- (점검 파일과 이 문서는 스스로를 증거로 세지 않는다.)

## 새 도구를 통과시키는 법

1. 이름은 `verb_noun`. 제목은 짧은 한국어.
2. 설명에 무엇을 돌려주는지, 아무것도 안 바꾸는지(또는 무엇을 만드는지), 단위를 적는다.
3. 스키마: `additionalProperties: false`, 모든 속성에 `type`과 `description`, 숫자에 `minimum`과 `maximum`, id에 `maxLength`, 배열에 `maxItems`.
4. `readOnly: true`면 정말 아무것도 쓰지 않게 만든다(캐시 파일도 쓰지 않는다). 기존 프로젝트를 고치면 `destructive: true`와 `dry_run`.
5. 오류는 `ToolError(status, code, path, hint)`로 낸다. `path`는 잘못된 인자 이름, `hint`는 고치는 방법. 새 코드는 `docs/cutroom-tools.md`에 백틱으로 적는다.
6. 결과에 절대 경로를 넣지 않는다(파일은 `image_url` 같은 상대 주소로).
7. `tool-check.ts`의 `RECIPES`에 최소 호출을 한 줄 추가한다(없으면 warn). 느리면 `SLOW_TOOLS`에 예산을 넣는다.
8. `apps/server/test/`에 테스트를 두고 `docs/cutroom-tools.md` 표에 한 줄 적는다.
9. `pnpm theia tools check --tool <이름>`으로 확인한다.

## 예외 허용 목록

`apps/server/src/editor/tool-check.allowlist.json`에 `{ "tool", "check", "reason" }`을 적는다. `check`는 문제 id(`contract.name_verb_noun` 등)이고, 등록표 전체 문제는 `tool`에 `(registry)`를 쓴다. 이유(`reason`)가 없거나 짧으면 점검이 실패한다. 더는 해당 문제가 없는 항목은 테스트가 실패시키므로 지워야 한다. 허용된 문제는 성적표에 `allowed`와 이유로 계속 보인다.

## 점검하지 않는 것

- **도구의 출력이 편집으로서 좋은지.** 컷 위치, 자막 문장, 썸네일 문구, 쇼츠 후보가 좋은 선택인지는 보지 않는다. 그것은 `review_edit`과 사람의 검토다.
- 합성 프로젝트 밖의 실제 미디어(긴 영상, 다른 코덱, 여러 채널)에서의 정확도와 속도.
- 모델이 필요한 도구의 결과 품질(음성 인식, 소리 정리). 모델이 없으면 건너뛰고, 있으면 호출이 성공하는지만 본다.
- 게시, 업로드 자체의 동작(점검은 막혀 있다는 것만 확인한다).
- MCP나 CLI 전송 계층(`editor-mcp.test.ts` 등 도구별 테스트의 몫). 점검은 등록표를 직접 부른다.
- 스키마가 문서의 설명과 일치하는지는 이름이 나오는지만 본다.
- 동시 호출, 중단, 오래 걸리는 작업의 취소.

## CI

`.github/workflows/ci.yml`이 push와 PR마다 macOS에서 계약 테스트, 서버와 Cutroom 타입 검사, CSS 린트, `pnpm theia tools check --skip-models`를 돈다. 이 파일은 GitHub에서 아직 실행해 보지 않았다.
