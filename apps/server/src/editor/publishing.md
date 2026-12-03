# YouTube 비공개 업로드와 공개 전환

타임라인을 내보낸 뒤 완성된 영상과 YouTube에 표시할 제목·설명을 확인하세요. **비공개 업로드**에 동의해야 전송을 시작합니다. 편집 프로젝트 이름과 YouTube 제목은 달라도 됩니다. 입력한 제목과 설명은 번역하지 않고 그대로 보내며, 기본 언어는 영어, 카테고리는 과학기술입니다.

업로드는 항상 비공개입니다. 완료 후 **공개 전환 검토**에서 실제 영상 제목·ID, 확인한 채널명·ID와 공개 결과를 보고 별도로 동의해야 **지금 공개하기**를 누를 수 있습니다. 비공개 업로드 동의, 썸네일 동의 또는 에이전트의 제안은 공개 권한이 아닙니다. 일부 공개, 예약, 삭제 또는 다시 공개하려면 YouTube Studio를 사용하세요. 업로드 기록과 공개 전환 기록은 각각 당시의 결과이며 현재 공개 범위를 보증하지 않습니다.

## 로컬 API

- `GET /editor/publish/status`는 `{mode,message}`를 반환합니다. `simulation`은 실제 채널에 영상을 보내지 않고, 키체인도 확인하지 않습니다. `live`는 로컬 키체인에 OAuth 항목이 있다는 뜻이지, 채널이나 업로드 권한을 검증했다는 뜻이 아닙니다. 이 조회는 YouTube에 접속하거나 토큰을 갱신하지 않습니다. 설정이 없거나 IC3 모드 또는 서버 쓰기 중단 상태라면 `disabled`를 반환합니다.
- 채널 소유자가 대상 채널 확인을 요청하면 **`POST /editor/publish/channel`**을 호출합니다. 본문은 필요 없고 확인 화면의 `x-editor-publish-mode: live`가 필요합니다. 서버가 인증된 채널을 조회한 결과 `{mode,channelId,title}`만 반환합니다. 이 조회는 API 할당량에 기록됩니다. 시뮬레이션 모드로 명시적으로 조회하면 실제 채널이 아닌 테스트 채널만 반환합니다. 단순 상태 조회나 편집기를 연 것만으로 이 요청을 보내지 마세요.
- **실제 업로드에는 `x-editor-channel-id`도 필수입니다.** 사용자에게 방금 조회한 채널 이름과 ID를 보여주고, 동의한 채널의 ID를 그대로 보냅니다. 서버가 업로드·재개·이전 완료 기록 반환 직전에 현재 채널을 다시 조회합니다. ID가 비었거나 달라지거나 조회에 실패하면 영상은 전송하지 않습니다. 첫 승인에 저장된 채널 ID는 덮어쓰지 않으며, 채널 ID가 없는 이전 버전의 실제 업로드 승인도 자동 연결하지 않습니다. 이 경우 YouTube Studio에서 기존 영상을 먼저 확인하고 필요한 경우에만 새로 내보내세요. 시뮬레이션 업로드에는 채널 ID가 필요하지 않습니다.
- `POST /editor/publish`의 본문에는 `{renderId,title,description,confirmed:true}`만 허용합니다. `renderId`는 서버에서 내보내기를 끝낸 영상의 ID입니다. 원본 파일 경로, 자산 ID, 공개 범위를 직접 지정할 수 없습니다. 제목은 1~100자, 설명은 UTF-8 기준 최대 5,000바이트입니다. 둘 다 꺾쇠(`<`, `>`)를 허용하지 않습니다.
- 스튜디오 클라이언트 헤더 또는 같은 출처 요청이라는 기존 조건에 더해, **`x-editor-publish-mode` 헤더가 필수**입니다. 확인 화면에서 본 `live` 또는 `simulation`을 그대로 보내세요. 헤더가 없거나 값이 잘못되면 `409 upload_mode_required`, 서버의 현재 모드와 다르면 `409 upload_mode_changed`입니다. 서버는 업로드도, 기존 완료 기록 반환도 하지 않습니다. 창을 다시 열어 모드를 확인해야 하며, 실제 업로드라고 가정해 자동 재전송해서는 안 됩니다.
- 완료 응답은 `{videoId,url,privacy:"private",simulated}`입니다. `simulated:true`면 `url:null`이며, 이 결과로 실제 YouTube에 올라간 영상은 없습니다. 실제 업로드에서는 영상을 다시 조회해 비공개 상태와 제목·설명, 업로드 식별 표시가 일치하는지 확인한 뒤 시청 URL을 반환합니다. 같은 요청을 반복하면 **당시 완료 기록**을 돌려줍니다. 이후 Studio에서 변경하거나 삭제한 상태까지 검증한 결과는 아닙니다.

## 별도 공개 검토

모든 요청에는 확인한 모드의 `x-editor-publish-mode` 및 기존 편집기 요청 보호가 적용됩니다. 다음 세 주소는 모두 POST입니다.

- `/editor/publish/public/receipt`: {renderId,videoId}. 로컬 장부에서만 {receipt:null|기록}을 조회합니다. 단순히 창을 열어도 YouTube에 요청하지 않습니다.
- `/editor/publish/public/preview`: 같은 본문. 완료된 비공개 업로드의 식별 표시, 영상과 편집본 해시, 연결 채널·실제 영상의 제목·설명·비공개 상태가 일치해야 {review}를 반환합니다. 이미 완료됐다면 기존 {receipt}만 반환합니다.
- `/editor/publish/public/confirm`: {renderId,videoId,title,channelId,channelTitle,digest,nonce,confirmPublic:true}. 서버가 채널·영상과 해시를 다시 확인합니다. 검토는 2분, 1회만 유효합니다. 서버 재시작, 다른 검토, 권한 만료, 불일치, IC3·비활성·닫힌 writer는 쓰기를 허용하지 않습니다. 동의와 nonce는 보관하지 않습니다.
- 공개 전환도 기존 writer가 먼저 장부에 기록합니다. YouTube에서 같은 영상·채널·제목을 **public**으로 다시 읽어야 실제 공개 기록이 생깁니다. 시뮬레이션 결과에는 `simulated:true`가 붙습니다. 응답을 놓치면 로컬 기록을 조회하세요. 불확실하거나 실패한 쓰기는 자동 또는 수동 재시도로 반복하지 않으며 Studio에서 확인해야 합니다. 나중에 외부에서 비공개로 바꿔도 과거 공개 기록이 재공개를 유발하지 않습니다.

## 썸네일

- `POST /editor/thumbnails`의 본문은 `{project,timeMs,title,kicker?,side?,style?}`입니다. `timeMs`는 시퀀스 ms이고 타임라인 안의 정수여야 합니다. `title`은 1~40자, 최대 두 줄(`\n`)입니다. `kicker`는 20자까지, `side`는 `left` 또는 `right`, `style`은 `clean`, `bold`, `box`입니다. 응답은 `{id,width,height,bytes,imageUrl}`입니다.
- 썸네일은 그 시점의 원본 프레임으로 만든 1280x720 JPEG이고 2MB 이하입니다. 자막과 그래픽은 넣지 않고 클립의 프레이밍만 적용합니다. 글자는 고른 쪽 너비의 55% 안에 들어갑니다. 같은 입력은 같은 ID와 같은 파일을 돌려줍니다. 파일은 `editor/thumbnails/<id>/thumb.jpg`에 있고 `GET /editor/thumbnails/:id/image`로 받습니다. 여기까지는 YouTube에 접속하지 않습니다.
- `POST /editor/publish/thumbnail`의 본문에는 `{videoId,thumbnailId,confirmed:true}`만 허용합니다. `/editor/publish`와 같은 조건을 지켜야 합니다. `x-editor-publish-mode` 헤더가 필수이고, 실제 업로드에는 방금 확인한 채널의 `x-editor-channel-id`도 필수입니다. 서버가 쓰기 직전에 현재 채널을 다시 조회합니다.
- **이 편집기 장부에 완료 기록이 있는 영상에만 올립니다.** 다른 영상 ID는 `404 video_not_uploaded`로 거절하고 YouTube에 요청하지 않습니다. 시뮬레이션으로 올린 영상은 실제 모드의 대상이 될 수 없고 그 반대도 같습니다(`409 approval_changed`). 영상을 올린 채널과 확인한 채널이 다르면 `409 approval_channel_changed`입니다.
- 쓰기는 같은 장부(`editor/publishing/ledger.sqlite`)에 `set_thumbnail`로 먼저 기록하고, 적용 뒤 영상을 다시 조회해 닫습니다. 같은 영상과 같은 썸네일로 다시 요청하면 YouTube에 다시 보내지 않고 `{videoId,thumbnailId,simulated}`를 돌려줍니다. 중간에 끊긴 요청은 다시 시도할 때 같은 기록으로 마칩니다. 영상 업로드가 진행 중이면 `409 upload_in_progress`입니다.
- 실제 채널 없이 검증하는 명령: `pnpm --filter @studio/server exec vitest run test/editor-thumbnail.test.ts test/editor-thumbnail-publish.test.ts`.

## 중단된 업로드를 다시 시도할 때

처음 확인한 영상과 제목·설명을 그대로 사용하세요. 서버는 외부에 데이터를 쓰기 전에 `editor/publishing/ledger.sqlite`에 내보내기 ID, 편집본과 영상 파일의 해시, 제목과 설명, 업로드 모드를 기록합니다. 한 번에 한 건만 진행하며, 겹치는 요청에는 `409 upload_in_progress`를 반환합니다. 프로세스가 종료되면 운영체제가 잠금을 해제합니다.

이전 업로드 연결이 살아 있으면 이어서 보내고, 이미 완료된 영상은 고유 표시로 찾아 사용합니다. 결과가 불확실하면 두 번째 영상을 올리지 않습니다. 실제 업로드였다면 YouTube Studio의 콘텐츠 목록을 먼저 확인하세요. 모드나 파일, 제목·설명을 바꾸려면 새로 내보내고 다시 확인해야 합니다. 시뮬레이션 기록을 실제 업로드 기록으로 재사용하지 않습니다.

편집기는 기존 비공개 업로더와 할당량 기록 기능을 사용합니다. 편집기 전용 장부는 기존 엔진의 동영상·주문·작업 목록과 분리되어 있어 엔진 재시작이 편집기 업로드를 실행하지 않습니다. 중단 후 복구하려면 장부와 내보낸 파일을 보관해야 합니다. 응답에는 업로드 세션 URL이나 인증 정보가 포함되지 않습니다.

## 실제 업로드를 위한 OAuth 설정

1. Google Cloud 프로젝트에서 YouTube Data API v3와 YouTube Analytics API를 켭니다. 데스크톱 앱용 OAuth 클라이언트로 **업로드할 채널**을 선택해 `youtube.force-ssl`, `yt-analytics.readonly` 권한과 오프라인 액세스를 승인합니다.
2. macOS **키체인 접근**에서 로그인 키체인에 암호 항목을 추가합니다. 서비스(항목 이름)는 `youtube-agent-studio`, 계정은 `youtube-oauth`입니다. 암호에는 `client_id`, `client_secret`, `refresh_token` 필드가 있는 인증 JSON을 저장합니다. 그 값은 편집기, 터미널 명령, 소스 코드, 로그에 입력하지 마세요.
3. 키체인이 잠겨 있다면 잠금을 풀고 다시 확인합니다. 권한이 만료되었거나 필요한 범위가 빠졌다면 해당 채널로 다시 승인하고 키체인 항목을 갱신한 뒤 **같은 내보내기**로 다시 시도하세요.

실제 채널이나 키체인 없이 검증하는 명령: `pnpm --filter @studio/server exec vitest run test/editor-publish.test.ts`.
