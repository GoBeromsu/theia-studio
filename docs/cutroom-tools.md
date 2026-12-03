# Cutroom 도구

Cutroom의 편집 기능을 화면 없이 호출하는 방법을 정리한 문서다. 바깥의 에이전트(Claude Code, Codex 등)나 스크립트가 같은 편집 명령으로 프로젝트를 고친다. 도구 안에서는 어떤 모델도 실행하지 않는다. 같은 입력은 항상 같은 결과를 낸다.

구현은 `apps/server/src/editor/tools.ts` 한 파일의 등록표다. 이 등록표를 세 가지 경로로 연다.

| 경로 | 주소 | 용도 |
|---|---|---|
| REST | `GET /editor/tools`, `POST /editor/tools/:name` | 스크립트, CLI |
| MCP | `POST /mcp` | MCP를 지원하는 에이전트 |
| CLI | `pnpm cutroom ...` | 터미널, 셸을 쓰는 에이전트 |

서버는 `pnpm dev`로 띄우고 API는 `http://127.0.0.1:4317`에 있다. 이 컴퓨터 안에서만 접근할 수 있다.

## 도구 목록

읽기 도구는 아무것도 바꾸지 않는다.

| 도구 | 종류 | 하는 일 |
|---|---|---|
| `list_projects` | 읽기 | 저장된 프로젝트 목록. 리비전과 초안 여부를 함께 준다. |
| `get_project` | 읽기 | 프로젝트 원문과 클립, 자막, 그래픽, 마커의 시퀀스 위치, 리비전. |
| `list_media` | 읽기 | 이미 가져온 미디어 목록. `asset_id`, 종류(`video`, `audio`), 폴더를 준다. |
| `get_captions` | 읽기 | 자막 글자와 시퀀스 시간. |
| `analyze_silence` | 읽기 | 클립별 무음 구간. 로컬 FFmpeg로 잰다. |
| `analyze_loudness` | 읽기 | 클립별 통합 음량(LUFS)과 트루 피크. 로컬 FFmpeg로 잰다. |
| `list_commands` | 읽기 | 편집 명령 전체. 스키마, 예시, 오류 코드를 준다. |
| `render_status` | 읽기 | 내보내기 진행 상태. |
| `create_draft` | 쓰기 | 프로젝트를 새 초안으로 복사한다. |
| `apply_commands` | 쓰기, 파괴 가능 | 편집 명령 묶음을 적용하고 저장한다. |
| `render` | 쓰기 | 저장된 프로젝트의 MP4 내보내기를 대기열에 넣는다. |
| `list_folders` | 읽기 | 미디어 폴더 목록과 항목별 폴더. |
| `move_media` | 쓰기 | 미디어를 폴더로 옮긴다. |
| `copy_to_drive` | 쓰기 | 내보낸 영상이나 프로젝트를 이 컴퓨터의 Google Drive 폴더로 복사한다. |
| `suggest_shorts` | 읽기 | 쇼츠로 쓸 만한 구간 후보와 점수. 로컬 FFmpeg로 잰다. |
| `create_short` | 쓰기 | 고른 구간을 9:16 초안 프로젝트로 만든다. |
| `create_shorts` | 쓰기 | 겹치지 않는 상위 후보 1~5개(기본 3개)를 템플릿을 적용한 9:16 초안으로 한 번에 만든다. |
| `list_short_templates` | 읽기 | 쇼츠 템플릿 6종(`clean`, `creator-bold`, `podcast`, `tutorial`, `quote`, `minimal`)과 설명. |
| `make_thumbnail` | 쓰기 | 타임라인의 한 시점에서 1280x720 JPEG 썸네일을 만든다. |
| `thumbnail_candidates` | 쓰기 | 장면을 점수화해 JPEG 후보를 만든다. 얼굴을 읽을 수 있으면 글자와 머리 영역을 분리하고, 읽을 수 없을 때는 사진 밖에 글자를 둔다. |
| `recommend_shorts` | 읽기 | 쇼츠로 쓸 구간 추천(최대 5개). 점수 100점 = 훅 30 + 문장 경계 30 + 말 밀도 20 + 용어 20, 첫 자막(훅), 발췌, 한 문장 이유, 경고(문장 중간 시작·끝, 60초 초과, 겹침 등). 아무것도 만들지 않는다. |
| `recommend_thumbnails` | 쓰기 | 썸네일 추천 정확히 3개: 얼굴 클로즈업 + 3단어, 질문형, 키워드 카드. 각 카드에 쓴 문구, 측정값(선명도, 얼굴 크기, 눈, 단어 수, 글자 대비), 경고, JPEG. `texts`로 문구를, `alts`로 다른 장면을 고른다. |
| `use_thumbnail` | 쓰기 | 만든 썸네일을 저장된 프로젝트의 "정한 썸네일"로 둔다(`null`이면 해제). 내보내기 창이 이것을 먼저 쓴다. 올리지는 않는다. |
| `list_versions` | 읽기 | 프로젝트의 저장된 버전 목록. 시각, 이유, 이름, 길이, 개수, 이전 버전과의 차이 요약을 준다. |
| `save_version` | 쓰기 | 현재 저장 상태를 버전(복원 지점)으로 남긴다. 내용이 같으면 기존 버전을 돌려준다. |
| `restore_version` | 쓰기, 파괴 가능 | 이전 버전을 현재 프로젝트로 되살린다. 현재 상태를 먼저 버전으로 남기므로 잃는 것은 없다. |
| `search_moments` | 읽기 | 말한 내용(색인한 미디어의 음성 텍스트)이나 한 프로젝트의 자막, 그래픽, 마커에서 글자로 순간을 찾는다. |
| `plan_glossary_graphics` | 읽기 | 자막에서 용어가 처음 나오는 위치를 찾아 아이콘·한영 정의 카드를 계획한다. 실제 삽입은 새 초안에서 `add_graphic`으로 한다. |
| `preview_edit_plan` | 읽기 | 원본 리비전과 편집 명령을 검증하고 저장하지 않은 차이를 돌려준다. |
| `save_edit_plan` | 쓰기 | 사용자가 검토한 계획의 전체 해시와 일치할 때만 새 초안에 저장한다. |
| `search_icons` | 읽기 | 용어 카드에 쓸 수 있는 내장 아이콘을 이름으로 찾는다. |
| `crew_capabilities` | 읽기 | 크루 명령이 받는 역할, 언어, 명령 종류와 스키마. |
| `route_crew_prompt` | 읽기 | 편집 요청 한 문장을 키워드로 크루 역할(cut, audio, caption, motion, color, translate)에 나눈다. 모델을 쓰지 않고 아무것도 쓰지 않는다. |
| `list_crew_presets` | 읽기 | 저장된 크루 프롬프트 프리셋 목록. |
| `apply_crew_preset` | 읽기 | 프리셋을 프롬프트, 역할, 언어로 풀어 돌려준다. 실행하거나 저장하지 않는다. |
| `save_crew_preset` | 쓰기 | 크루 프롬프트 프리셋을 이 컴퓨터에 저장한다(`id`를 주면 교체). `dry_run`으로 미리 볼 수 있고 이전 기록을 돌려준다. |
| `delete_crew_preset` | 쓰기, 파괴 가능 | 프리셋을 지운다. 지운 기록과 되돌리는 명령(`undo`)을 돌려준다. |
| `run_crew_command` | 쓰기, 파괴 가능 | 타입이 정해진 크루 명령 하나(`route`, `list_presets`, `save_preset`, `apply_preset`, `delete_preset`)를 검증해 실행한다. |
| `enhance_audio` | 쓰기 | 로컬 DeepFilterNet(mlx-audio)으로 소리를 정리해 새 미디어 항목으로 저장한다. 원본은 그대로이고, 6 kHz 위 에너지가 1 dB를 넘게 늘면 등록하지 않고 `enhance_rejected`로 끝난다. |
| `plan_cuts_external` | 읽기 | 설치된 auto-editor가 찾은 컷 구간을 명령 묶음 계획으로 돌려준다. 저장하지 않는다. |
| `run_skill` | 쓰기 | 스킬(도구 호출의 고정된 순서)을 새 초안에서 시작하고 실행 id를 돌려준다. `wait: true`면 끝날 때까지 기다린다. |
| `skill_status` | 읽기 | 스킬 실행의 상태와 단계별 결과. |

각 도구의 입력 스키마는 `pnpm cutroom tools`로 확인한다. 모든 스키마는 정의하지 않은 키를 거부한다.

도구 품질은 `pnpm theia tools check`로 한 번에 점검한다(계약, 동작, 안전, 문서·테스트 연결). 무엇을 어떻게 보는지, 새 도구를 통과시키는 법은 [tool-quality.md](tool-quality.md)에 있다.

## 시간과 식별자

- 시간은 정수 밀리초다. 명령의 `*_ms`는 편집된 타임라인 기준인 시퀀스 시간이다. 구간은 시작을 포함하고 끝을 포함하지 않는다.
- 프로젝트 원문 안의 `inMs`, `outMs`, 자막 `startMs`는 원본 미디어 시간이다. 시퀀스 위치는 `get_project`의 `sequence`에서 읽는다.
- 대상은 `clip_id`, `caption_id`, `graphic_id`, `marker_id`, `music_id`로 지정한다. 새로 만든 항목의 id는 `apply_commands` 결과의 `created`에 들어 있다. 같은 프로젝트에 같은 명령을 적용하면 id도 같다.

## 초안 규칙

`apply_commands`와 `restore_version`은 초안만 받는다. 원본에 호출하면 `original_protected` 오류가 나고, 힌트가 `create_draft`를 안내한다. 원본을 일부러 고칠 때만 `allow_original: true`를 넣는다. 이 규칙은 `dry_run`에도 똑같이 적용한다. `apply_commands`는 저장하기 직전의 상태를 버전(이유 `agent`)으로 남긴다.

`create_draft`는 프로젝트를 새 id로 복사하고 제목을 `<원래 제목> · 초안`으로 붙인다. `title`을 주면 그 제목을 쓴다. 초안 기록은 편집 데이터 폴더의 `drafts.json`에 `{draftId, sourceId, createdAt}`으로 남는다. `create_short`가 만든 쇼츠도 같은 파일에 초안으로 기록되므로 `allow_original` 없이 고칠 수 있다. 초안도 보통 프로젝트라서 Cutroom 화면의 프로젝트 메뉴에서 열 수 있다. 초안을 원본에 합치는 도구는 없다. 화면에서 초안을 열어 확인하고 그대로 쓰면 된다.

## 리비전

프로젝트에는 저장할 때마다 1씩 오르는 `revision`이 있다. `apply_commands`에는 마지막으로 읽은 값을 `expected_revision`으로 넣는다. 그 사이 화면이나 다른 호출이 저장했다면 `stale_revision` 오류가 나고 `current_revision`을 알려 준다. 이때는 `get_project`로 다시 읽고 명령을 새로 계산한다.

## apply_commands

```json
{ "project_id": "...", "expected_revision": 1, "commands": [{ "op": "ripple_delete", "start_ms": 1000, "end_ms": 1800 }], "dry_run": true }
```

- 묶음은 전부 적용되거나 전혀 적용되지 않는다. 한 묶음은 최대 200개다.
- 명령은 순서대로 적용한다. 뒤 명령은 앞 명령의 결과를 본다. `ripple_delete`는 뒤쪽을 당기므로 여러 구간을 지울 때는 타임라인의 뒤쪽 구간부터 보낸다.
- `dry_run: true`는 검증과 계산만 하고 디스크에 아무것도 쓰지 않는다. 결과 모양은 실제 실행과 같다.

결과는 다음과 같다.

```json
{
  "project_id": "...", "revision": 2, "dry_run": false, "saved": true,
  "summary": ["1초~1.8초 삭제 (0.8초 줄임)"], "created": [{ "index": 0, "ids": ["..."] }],
  "duration_ms_before": 7000, "duration_ms_after": 6200,
  "counts_before": { "clips": 2, "captions": 1, "graphics": 0, "markers": 1, "music": 0 },
  "counts_after": { "clips": 3, "captions": 1, "graphics": 0, "markers": 1, "music": 0 }
}
```

명령 종류는 21개이고 영역은 `cut`, `audio`, `caption`, `motion`, `project`다. 목록과 스키마의 원본은 `contracts/editor-commands.ts`이며 `list_commands`가 그대로 돌려준다.

## 음악

음악은 영상 클립과 별도의 한 줄(A2)에 놓인다. 명령은 `add_music`, `set_music`, `delete_music` 세 가지이고 영역은 `audio`다.

- `add_music`의 `asset_id`는 소리가 있는 미디어면 된다. 소리만 있는 항목(`list_media`의 `kind`가 `audio`)과 소리가 있는 영상 모두 쓸 수 있다. 소리만 있는 항목은 `add_clip`으로 넣을 수 없고, 넣으려 하면 `unknown_asset` 오류와 함께 `add_music`을 쓰라는 힌트가 나온다.
- `start_ms`는 시퀀스 시간이다. 음악은 컷을 해도 따라 움직이지 않는다. `in_ms`, `out_ms`는 음악 파일 안의 위치다. 시퀀스 끝을 넘는 부분은 재생되지 않는다.
- `gain_db`는 -60~12 dB(0.5 단위), `fade_in_ms`, `fade_out_ms`는 페이드 길이다. `duck: true`는 말소리가 나는 동안 음악을 12 dB 낮춘다.
- 음악끼리는 겹칠 수 없고 한 프로젝트에 32개까지다. 새 음악의 id는 결과의 `created`에 들어 있다.
- 내보낼 때 음악은 대사와 합쳐진다. 음량 맞춤(`set_sequence`의 `loudness_lufs`)을 켜면 합친 소리 전체를 목표에 맞춘다. 끄면 합친 소리가 -1 dBFS를 넘는 순간에만 리미터가 눌러 준다. 넘지 않으면 소리는 그대로다. 음악이 없는 내보내기에는 리미터를 쓰지 않는다.

```sh
pnpm cutroom call list_media
# => {"media":[{"asset_id":"<음악 id>","name":"bgm.mp3","kind":"audio","folder":"음악", ...}]}
pnpm cutroom call apply_commands '{"project_id":"<초안 id>","expected_revision":1,
  "commands":[{"op":"add_music","asset_id":"<음악 id>","start_ms":0,"gain_db":-18,"duck":true}]}'
```

## 미디어 폴더와 Drive

- `list_folders`는 미디어 폴더와 항목별 위치를 준다. `move_media`는 항목을 폴더로 옮긴다. 폴더는 이름표일 뿐이어서 파일은 움직이지 않고 프로젝트도 그대로 동작한다. 없는 폴더는 옮길 때 생긴다. 깊이는 4단계까지이고 `""`는 최상위다.
- `copy_to_drive`는 끝난 내보내기(MP4와 SRT) 또는 프로젝트(JSON과 OpenTimelineIO)를 이 컴퓨터의 Google Drive for desktop 폴더 `Cutroom/<제목>/`으로 복사한다. `render_id`와 `project_id` 가운데 하나만 준다.
- 로컬 파일 복사일 뿐이다. Drive API를 쓰지 않고, 공유하지 않으며, 덮어쓰지 않는다. 같은 이름이 있으면 ` (2)`를 붙인다. 업로드는 Google Drive 앱이 한다.
- 결과의 경로는 Drive 폴더 기준 상대 경로이고 계정은 가려서 표시한다. Drive 계정이 여러 개 연결되어 있으면 `editor_drive_choose` 오류가 나고 힌트에 `mount_id` 목록이 나온다. 그 값을 `mount_id`로 넣어 다시 호출한다. Drive 앱이 없으면 `editor_drive_missing` 오류가 난다.

```sh
pnpm cutroom call render '{"project_id":"<초안 id>"}'
pnpm cutroom call render_status '{"render_id":"<id>"}'          # ready가 될 때까지
pnpm cutroom call copy_to_drive '{"render_id":"<id>"}'
# => {"mount":{"id":"...","label":"g***@gmail.com"},"folder":"Cutroom/바닷가","files":[{"name":"...","path":"Cutroom/바닷가/...","bytes":1234567}, ...]}
```

## 쇼츠

- `suggest_shorts {project_id, count?}`는 15~60초 길이의 후보 구간을 점수순으로 준다. 점수는 0~60이고 자막 문장의 시각, 무음, 음량으로 계산한다. 모델을 쓰지 않으므로 같은 프로젝트에는 같은 후보가 나온다. 후보의 `id`(`s1`이 1등)는 그 응답 안에서만 쓰는 이름표다.
- `create_short {project_id, start_ms, end_ms, title?, zoom?}`는 그 구간만 남긴 9:16 프로젝트를 새로 만든다. 제목은 `<제목> · 쇼츠`다. 구간 안의 클립, 자막, 그래픽, 마커, 클립 오디오, 음악을 가져온다. 원본은 바뀌지 않는다. `zoom`을 주면 모든 클립을 가운데 기준으로 확대한다.
- `create_shorts {project_id, count?, template?}`는 서로 겹치지 않는 상위 후보로 쇼츠 초안을 여러 개 만들고 템플릿(자막 프리셋, 훅 카드, 확대, 페이드)을 명령 묶음으로 적용한다. 같은 프로젝트에는 같은 구간과 제목이 나온다. `podcast` 템플릿의 배경은 흐린 영상이 아니라 검은색이다.
- 만든 쇼츠는 초안이다. 이어서 `apply_commands`로 훅 그래픽이나 자막을 넣고 `render`로 내보낸다.
- 후보 순서와 제목을 구독 에이전트에게 맡기는 기능(`POST /editor/shorts/rank`)은 도구가 아니다. 구독 사용량을 쓰므로 화면에서 동의한 뒤에만 실행한다. `docs/cutroom-director.md`에 설명이 있다.

```sh
pnpm cutroom call suggest_shorts '{"project_id":"<원본 id>","count":3}'
# => {"score_max":60,"candidates":[{"id":"s1","start_ms":5000,"end_ms":39500,"score":41,"reasons":["..."]}, ...]}
pnpm cutroom call create_short '{"project_id":"<원본 id>","start_ms":5000,"end_ms":39500,"title":"왜 다들 여기서 멈출까"}'
# => {"project_id":"<쇼츠 id>","aspect":"9:16","title":"왜 다들 여기서 멈출까 · 쇼츠","revision":1, ...}
```

## 오류

실패는 항상 같은 모양이다. REST는 4xx 상태로, MCP는 `isError: true`인 결과로 돌려준다. CLI는 종료 코드 1을 낸다.

```json
{ "error": { "code": "unknown_clip", "path": "commands[1].clip_ids[0]", "hint": "... must be one of: a, b", "index": 1, "op": "delete_clips" } }
```

`code`는 종류, `path`는 틀린 인자의 위치, `hint`는 고치는 방법이다. 자주 보는 코드는 다음과 같다.

| 코드 | HTTP | 뜻 |
|---|---|---|
| `invalid_arguments` | 400 | 도구 인자의 모양이 스키마와 다르다. |
| `original_protected` | 403 | 초안이 아닌 프로젝트를 고치려 했다. |
| `unknown_project`, `unknown_tool` | 404 | id나 도구 이름이 없다. |
| `stale_revision` | 409 | `expected_revision`이 현재 리비전과 다르다. |
| 명령 오류(`unknown_clip`, `outside_timeline` 등) | 422 | 명령 하나가 틀렸다. 전체 목록은 `list_commands`의 `error_codes`에 있다. |

## 예시: 무음을 잘라 내보내기

```sh
pnpm cutroom call list_projects
pnpm cutroom call create_draft '{"project_id":"<원본 id>"}'
# => {"project_id":"<초안 id>","revision":1,"title":"바닷가 · 초안", ...}

pnpm cutroom call analyze_silence '{"project_id":"<초안 id>","min_ms":600}'
# => {"clips":[{"clip_id":"a","ranges":[{"start_ms":1000,"end_ms":1800},{"start_ms":3200,"end_ms":3900}]}], ...}

# 뒤쪽 구간부터 지운다. 먼저 dry_run으로 확인한다.
pnpm cutroom call apply_commands '{"project_id":"<초안 id>","expected_revision":1,"dry_run":true,
  "commands":[{"op":"ripple_delete","start_ms":3200,"end_ms":3900},{"op":"ripple_delete","start_ms":1000,"end_ms":1800}]}'
# => {"saved":false,"duration_ms_before":7000,"duration_ms_after":5500,"summary":[...]}

# 같은 호출에서 dry_run만 뺀다.
pnpm cutroom call apply_commands '{"project_id":"<초안 id>","expected_revision":1,
  "commands":[{"op":"ripple_delete","start_ms":3200,"end_ms":3900},{"op":"ripple_delete","start_ms":1000,"end_ms":1800}]}'
# => {"saved":true,"revision":2, ...}

pnpm cutroom call render '{"project_id":"<초안 id>"}'
# => {"render_id":"<id>","status":"queued"}
pnpm cutroom call render_status '{"render_id":"<id>"}'
# => {"status":"ready","video_url":"/api/editor/renders/<id>/video","srt_url":"..."}
```

`video_url`은 웹 화면의 `/api` 기준 경로다. API 서버에 직접 요청할 때는 앞의 `/api`를 뺀다. 인자가 길면 `pnpm cutroom call apply_commands @commands.json`처럼 파일로 넘기거나 `-`로 표준 입력을 쓴다.

## CLI

```sh
pnpm cutroom tools
pnpm cutroom call <도구> '<JSON 인자>'
pnpm cutroom mcp-config
```

- 서버 주소는 `STUDIO_API_URL` 환경 변수로 바꾼다. 기본값은 `http://127.0.0.1:4317`이다.
- 출력은 JSON이다. 종료 코드는 성공 0, 도구 오류 1, 사용법이나 연결 문제 2다.

## MCP

`pnpm cutroom mcp-config`는 연결 설정을 화면에 출력만 한다. 사용자 설정 파일은 건드리지 않는다.

```sh
claude mcp add --transport http cutroom http://127.0.0.1:4317/mcp --header "x-studio-client: agent"
```

```toml
# ~/.codex/config.toml
[mcp_servers.cutroom]
url = "http://127.0.0.1:4317/mcp"
http_headers = { "x-studio-client" = "agent" }
```

- 프로토콜은 JSON-RPC 2.0이고 Streamable HTTP의 단일 JSON 응답만 쓴다. SSE 스트림과 세션은 없다.
- 지원 메서드는 `initialize`, `ping`, `tools/list`, `tools/call`이다. 프로토콜 버전은 `2025-06-18`, `2025-03-26`, `2024-11-05`를 받는다.
- 도구마다 `readOnlyHint`, `destructiveHint` 주석을 붙였다. `destructiveHint`가 참인 도구는 `apply_commands` 하나다.
- `x-studio-client: agent` 헤더는 로컬 쓰기 보호를 통과하되 도구(`/editor`, `/mcp`)에만 쓸 수 있다. 업로드, 썸네일 게시, 공개 전환 경로는 이 신원을 403 `owner_only`로 거절한다. 실제 공개 전환은 편집기에서 동의한 뒤 이 Mac의 확인 창에서 한 번 더 승인해야 한다. 루프백이 아닌 `Origin`이 붙은 요청은 계속 거절한다.
- Codex의 HTTP 헤더 설정 키는 이 저장소에서 실제 Codex로 확인하지 않았다. Codex 버전에 따라 이름이 다를 수 있다.

## 버전

- 프로젝트 기록은 git처럼 쌓인다. 화면의 자동 저장, 에이전트 적용, 내보내기, 되돌리기 직전마다 버전이 생기고 프로젝트마다 200개까지 남는다. 넘치면 이름 붙은 버전과 하루 한 개씩만 남긴다.
- `save_version {project_id, label?}`는 위험한 편집 전에 부른다. `list_versions`의 `changes`에는 "클립 3개 삭제", "길이 −1분 12초" 같은 한국어 요약이 들어 있다.
- `restore_version {project_id, version_id, expected_revision}`은 새 리비전을 만든다. 리비전이 다르면 `project_conflict` 오류가 난다. 되살린 버전의 미디어가 지워졌으면 현재 프로젝트는 그대로 두고 오류를 낸다.

## 순간 찾기

- `search_moments {query, scope?}`의 `scope`가 `said`(기본)이면 미디어에서 말한 내용을 찾는다. 색인은 화면의 미디어 검색에서 소유자가 직접 시작하며 도구는 받아쓰기를 시작하지 않는다. `unindexed_media`가 0보다 크면 아직 찾을 수 없는 미디어가 있다는 뜻이다. 결과 시간은 원본 미디어 ms라서 `add_clip`의 `in_ms`, `out_ms`에 바로 쓸 수 있다.
- `scope: "project"`와 `project_id`를 주면 그 프로젝트의 자막, 그래픽, 마커 글자를 찾는다. 결과 시간은 시퀀스 ms다.
- 대소문자, 띄어쓰기, 문장부호는 무시한다. 화면에 보이는 것을 찾는 검색은 없다.

## 썸네일

- `make_thumbnail`은 `time_ms`(시퀀스 ms) 시점의 원본 프레임으로 1280x720 JPEG를 만든다. 자막과 그래픽은 들어가지 않고 클립의 프레이밍은 적용된다.
- `title`은 1~40자다. `\n` 하나로 두 줄을 나눈다. 한 줄이 길면 두 줄로 나누고 글자 크기를 줄인다. 글자는 화면 너비의 55%를 넘지 않는다.
- `kicker`는 제목 위의 작은 줄이고 20자까지다. `side`는 `left`(기본) 또는 `right`, `style`은 `clean`(기본), `bold`, `box` 가운데 하나다.
- 같은 인자는 같은 `thumbnail_id`와 같은 파일을 준다. 파일은 2MB 이하다. 결과의 `path`는 이 컴퓨터의 파일 경로이고 `image_url`은 웹 `/api` 기준 경로다.
- `thumbnail_candidates {project_id, title, kicker?, count?}`는 후보를 1~3개 준다. 각 후보의 `thumbnail_id`는 `make_thumbnail`의 결과와 똑같이 쓴다. 피부색 비율은 얼굴 인식이 아니라 대략의 지표다.
- 이 도구는 파일만 만든다. YouTube에 올리는 일은 도구로 열지 않았고 내보내기 창에서 동의한 뒤에만 한다.

```sh
pnpm cutroom call make_thumbnail '{"project_id":"<id>","time_ms":12000,"title":"제주 한 달 살기\n진짜 비용","side":"left","style":"bold"}'
# => {"thumbnail_id":"...","path":".../thumbnails/<id>/thumb.jpg","image_url":"/api/editor/thumbnails/<id>/image","width":1280,"height":720,"bytes":123456, ...}
```

## 없는 것

- 재생 제어가 없다. 재생, 정지, 플레이헤드 이동, 선택 상태는 도구로 다룰 수 없다.
- 미디어 가져오기가 없다. 새 영상과 음악은 Cutroom 화면에서 가져온 뒤 `list_media`로 id를 읽는다. 폴더 이름 바꾸기와 삭제도 화면에서 한다.
- 도구 안에 AI가 없다. 무엇을 자를지 정하는 일은 호출하는 쪽의 몫이다. 구독 디렉터와 역할 에이전트는 이 도구 목록에 들어 있지 않다.
- 초안을 원본에 합치거나 초안을 지우는 도구가 없다. 되돌리기는 `save_version`으로 남긴 지점을 `restore_version`으로 되살리거나 초안을 새로 만드는 방법으로 한다.
- 내보낸 파일을 내려받는 도구가 없다. `render_status`가 주는 경로로 직접 받거나 `copy_to_drive`로 Drive 폴더에 복사한다. YouTube 업로드는 도구로 열지 않았다.
- OTIO와 EDL 내보내기는 별도 REST 경로이고 도구 목록에는 없다. `copy_to_drive`에 `project_id`를 주면 OTIO 파일이 함께 복사된다.
- 화면이 열려 있을 때 도구가 저장한 리비전을 화면이 바로 반영하는지는 웹 쪽 구현에 달려 있다. 화면에 저장하지 않은 편집이 있으면 화면의 다음 저장이 충돌로 거절된다.

## Independent operation and the human boundary

`pnpm dev` is sufficient to host the loopback editor. For the exact state-bound propose/review/save flow and the separation of a provider's suggestion from a tool receipt, see [standalone editing](cutroom-agent-contract.md). No provider tool may publish or promote a video to public. These are separate actions in the export screen. The [subscription matrix](subscription-providers.md) distinguishes installation, model discovery, included use, and measured execution. Captions, alignment and local exports do not require Aside.

## Graphic placement and motion

- `plan_graphic_placement {project_id, ids?}` (read-only): samples 3-6 clean frames across each graphic's whole time, finds faces with the local Apple Vision helper (nothing leaves the Mac) and returns per graphic `status` (ok | moved | no_clear_place | unmeasured), `current_place`, `current_overlap` (share of a face covered), `best_place`, optional `shift` / `shorten`, and `commands`. No detector: error `face_detector_unavailable` with a hint.
- `set_graphic {graphic_id, place?, start_ms?, end_ms?, clear?: ["place"]}`: move or retime one graphic. Places for every non-term kind: top-left, top, top-right, upper-left, upper-right, left, center, right, lower-left, lower, lower-right (absent = the kind's usual position). Term cards keep left, right, upper-left, upper-right, top, lower.
- `set_sequence {motion: calm | standard | lively | off}`: project motion of the graphics (chapter card, callout pop + underline, staggered quote, lower-third wipe, exits). Absent/off = the original slide and fade; old projects render unchanged.
- `review_edit` adds `graphic_covers_face` (warning) or `graphic_face_check_skipped` (note), measured once per project revision.

## Tracks

- `list_tracks` `{project_id}` (read-only): the tracks of a project (V1 to V4, A1 to A3) with their switches (hidden, locked, muted, solo) and the clips on each, in sequence ms.
- `place_clips` `{project_id, items: [{asset_id, track, start_ms?, in_ms?, out_ms?, after?}], fit?}` (read-only): plans where media goes on which track. Times are integer milliseconds. Returns `commands` for `apply_commands`, one placement per item, and a summary. V1 stays the magnetic main track; upper tracks and A2/A3 take freely placed clips.
- Commands: `add_overlay` (lane 2, 3 or 4, `fit`), `set_overlay`, `split_overlay`, `duplicate_overlay`, `set_track {track, hidden?, locked?, muted?, solo?}`.
