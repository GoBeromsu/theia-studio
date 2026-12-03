# 로컬 영상 가져오기와 내보내기

**편집기는 사용자가 선택한 파일을 덮어쓰지 않는다.** 새로 가져온 파일의 바이트는 서버의 로컬 편집 데이터 폴더에 그대로 보관한다. 타임라인 재생과 렌더링은 이 원본 대신 **같은 편집용 MP4**를 읽는다. 덕분에 HEVC나 WebM을 가져와도 브라우저에서 확인한 지점과 최종 컷의 기준이 같다. 이 작업만으로 YouTube나 외부 서버에 영상을 보내지는 않는다.

## 어떤 파일이 남나

| 위치 (편집 데이터 폴더 기준) | 용도 |
| --- | --- |
| `assets/<id>/source.original` | 업로드한 파일 그대로의 보관본. 원래 컨테이너, 트랙, 메타데이터가 남는다. 웹 API는 이 파일을 제공하지 않는다. 복구하려면 복사한 뒤 원래 확장자를 붙이면 된다. |
| `assets/<id>/media.mp4` | 편집용 영상. 미리보기, 파형·썸네일 생성, 편집 지원과 최종 렌더링이 읽는 파일이다. |
| `assets/<id>/asset.json`, `frame-*.jpg` | 표시 이름, 길이, 크기, 파형 및 탐색용 이미지. 이름은 경로가 아닌 표시용으로만 저장한다. |
| `renders/<id>/project.json`, `video.mp4`, `captions.srt` | 내보내기를 요청한 시점의 편집본과 그 결과물. `ready`가 되기 전에는 결과물을 내려받을 수 없다. |

가져오기가 실패하면 이번 전송의 임시 복사본을 정리한다. 같은 파일을 다시 가져오면 새 ID를 발급하므로 디스크 사용량도 늘어난다. 이전 버전에서 이미 가져온 영상에는 `source.original`이 없을 수 있다. 기존 프로젝트는 그대로 열리지만, 보관본이 필요하면 사용자가 가지고 있는 원본을 다시 가져와야 한다. 재가져오기가 기존 클립의 ID를 바꾸지는 않는다. 번들 데모는 라이브러리에 복사하지 않고 `apps/server/demo`에서 읽는다.

## 코덱과 품질

- 확장자만 보지 않는다. FFprobe로 실제 영상 트랙·크기·재생 시간을 확인하고 FFmpeg로 JPEG 프레임을 만들 수 있어야 영상으로 등록한다. 빈 파일, 일반 텍스트, 자막만 있는 파일, 네트워크 주소·플레이리스트는 받지 않는다. 영상 트랙 없이 소리만 있는 파일은 아래의 오디오 항목이 된다. MP4/MOV, Matroska/WebM 등 지원 컨테이너에서도 설치된 FFmpeg가 디코딩할 수 있어야 한다.
- 첫 영상 트랙(앨범 표지 제외)과 첫 오디오 트랙만 편집용 MP4에 넣는다. H.264 8비트 `yuv420p` 영상과 AAC 오디오는 가능한 경우 스트림을 복사한다. 나머지 영상은 원본 해상도 기준 H.264/8비트 4:2:0으로 변환하고, 필요한 경우 가로·세로를 짝수 화소로 맞춘다. AAC가 아닌 오디오는 2채널 AAC로 변환한다. 소리가 없던 영상에 가져오기 단계에서 소리를 만들지는 않는다.
- 편집용 MP4는 **항상 무손실 원본이 아니다**. HEVC·10비트·다중 트랙 원본을 그대로 내보내거나 HDR·색관리·메타데이터를 그대로 보존하는 기능은 없다. 최종 MP4 역시 캔버스, 컷, 자막을 반영해 다시 인코딩한다. 원본으로 다른 마스터를 만들려면 `source.original` 또는 사용자가 선택했던 파일을 사용한다.

## 제한과 결과물

- 가져오기: 파일 하나당 **512 MiB**, 최대 **1시간**, 긴 변 **4096화소** 및 총 **4096×2304화소** 이하. 동시에 2개까지 처리한다. 편집용 MP4가 1 GiB에 이르거나 끝까지 만들어지지 않으면 등록하지 않는다. 원본 보관본·편집용 MP4·썸네일이 모두 들어갈 디스크 공간이 필요하다.
- 내보내기: **1시간, 클립 200개, 자막 600개**, 편집본 JSON 1 MiB 이하. 서버는 실행 중인 작업을 포함해 8개까지 받고 한 번에 하나씩 렌더링한다. 중간 영상·PCM 오디오와 완성본을 위한 여유 공간이 추가로 필요하다.
- 영상은 H.264 MP4, 고정 30fps다. 가로 1920×1080, 세로 1080×1920 또는 정사각형 1080×1080에 비율을 유지해 맞추고 남는 부분을 검은색으로 채운다. 컷은 밀리초로 지정하되 화면에 나타나는 시점은 30fps 프레임 경계를 따른다. AAC 오디오는 48kHz 스테레오이며, 소리 없는 클립이나 전체 음소거는 실제 무음 샘플을 넣는다.
- 한글 자막은 하단의 반투명 검정 바탕에 흰 글씨로 영상에 새긴다. 별도 UTF-8 SRT는 클립 순서·잘린 길이를 반영한 **시퀀스 시간**을 쓴다. MP4의 자막은 끌 수 없다. 서버가 작업 도중 중단되면 미완성 결과는 제공하지 않으며, 편집본에서 다시 내보낸다.

## 내보내기 속도: 병렬 클립, 세그먼트 캐시, 하드웨어 인코더

- **병렬:** 내보내기 작업은 여전히 한 번에 하나지만, 그 안의 클립은 작업자 여러 개가 동시에 인코딩한다. x264는 `min(4, 성능 코어 / 2)`개(인코더 스레드 합계가 논리 코어 수를 넘지 않게), VideoToolbox는 최대 6개, 어느 쪽이든 RAM 2 GiB당 1개까지다. `CUTROOM_RENDER_WORKERS`(1~8)로 고정할 수 있다. 목록은 항상 클립 순서로 쓰므로 결과 파일은 작업자 수와 무관하게 같다(x264는 바이트 단위로 동일). 한 클립이 실패하거나 서버가 닫히면 실행 중인 FFmpeg를 모두 멈추고 `work` 폴더를 지운다.
- **인코더:** `POST /editor/renders?encoder=auto|x264|videotoolbox&quality=draft|standard|high`(본문은 그대로 편집본, 기본 `auto`/`standard`). `auto`는 draft·standard에서 `h264_videotoolbox`가 실제로 동작하면 그것을 쓰고, high는 x264를 쓴다. x264 standard(veryfast, CRF 18)가 기준 경로이며 결과가 결정적이다. 하드웨어 출력은 실행마다 비트가 같지 않으므로 화소를 비교하는 테스트는 x264만 쓴다: `CUTROOM_ENCODER=x264`는 모든 내보내기와 HDR 가져오기를 x264로 고정하고, 테스트 실행기 안에서는 `auto`가 x264다. VideoToolbox는 고정 30fps, yuv420p, BT.709 태그, 2초 GOP에 비트레이트 목표(1080p 기준 draft 6 / standard 12 / high 20 Mbit/s, 화소 수에 비례)를 쓴다. 한 세그먼트의 하드웨어 인코딩이 실패하면 그 세그먼트만 x264로 다시 만들고 `job.json`의 `render.fallback`에 클립 번호를 남긴다.
- **세그먼트 캐시:** 클립마다 영상(MP4)과 소리(PCM WAV)를 따로 `render-cache/objects/<sha256>.mp4|wav`에 둔다. 키는 `CODE_VERSION`, FFmpeg 버전, 소스 항목(id·크기·수정 시각), 입력 인자, 그 세그먼트의 필터 그래프 전문, 그래프가 읽는 자막·그래픽 텍스트 내용, 출력 인자의 해시다. 그래프에 프레임 위상·프레이밍·자막 구간이 모두 들어 있으므로, 바뀌지 않은 클립은 다음 내보내기에서 하드 링크로 재사용된다(자막 하나를 고치면 그 클립의 영상만, 볼륨을 고치면 그 클립의 소리만 다시 만든다). 음악 믹스, 음량 맞춤, 마지막 AAC 인코딩은 매번 다시 한다. 색인(`index.json`)은 파일 크기와 마지막 사용 시각을 기록하고 기본 8 GiB(`CUTROOM_RENDER_CACHE_BYTES`, `CUTROOM_RENDER_CACHE=off`)를 넘으면 오래 안 쓴 것부터 지운다. 파일과 색인은 임시 이름으로 쓴 뒤 이름을 바꾸며, 색인과 크기가 다른 파일은 제공하지 않고 지운다. 폴더 전체를 지워도 안전하다. 그래프를 만드는 코드가 키에 보이지 않는 방식으로 바뀌면 `render-cache.ts`의 `CODE_VERSION`을 올린다.
- **상태:** `GET /editor/renders/capabilities` → `{videotoolbox, workers, cacheBytes, cacheLimitBytes}`. 끝난 작업의 `job.json`에는 `render: {encoder, quality, workers, clips, video:{encoded,cached}, audio:{encoded,cached}, fallback, ms}`가 남는다.
- **HDR 가져오기:** HLG·PQ 소스의 톤 매핑(`HDR_TO_SDR`)은 필터 스레드 8개로 돌고, VideoToolbox가 있으면 디코딩과 인코딩(1080p30 기준 16 Mbit/s)을 하드웨어로 한다. 실패하면 같은 톤 매핑으로 x264(CRF 19) 경로를 다시 실행한다.

## 오디오, 폴더, 폴더 가져오기, Google Drive

- **오디오 항목:** MP3, M4A, WAV, AAC, FLAC처럼 소리만 있는 파일은 `kind: "audio"`인 항목이 된다. 편집용 파일은 `assets/<id>/media.m4a`(AAC, AAC가 아니면 48kHz 스테레오로 변환)이고 파형만 있으며 크기는 0×0, 포스터와 프레임은 없다. 영상 클립으로는 쓸 수 없다. 서버의 영상 경로(`resolveEditorAsset`)는 오디오 항목을 `editor_asset_audio_only`로 거절하고, 음악 기능은 `resolveEditorMedia`로 읽는다. 영상 항목의 기록에는 `kind`를 쓰지 않으므로 기존 기록은 그대로다.
- **폴더는 이름표다.** 폴더 경로는 항목 기록(`asset.json`의 `folder`)에 저장하므로 옮겨도 미디어 파일은 움직이지 않는다. 경로는 `/`로 나누고 최대 4단계, 한 단계 1~60자, NFC로 저장한다. `/`로 시작하거나 `..`을 쓸 수 없다. 빈 폴더와 데모 항목의 위치만 `folders.json`에 둔다. 비어 있는 폴더만 지울 수 있다.
- **로컬 폴더 가져오기:** 홈 폴더 안의 실제 폴더만 받는다. 편집 데이터 폴더, 숨김 폴더, `~/Library`(CloudStorage 제외)는 거절한다. 하위 3단계, 200개까지 `mp4 mov m4v webm mkv mp3 m4a wav aac flac` 파일을 업로드와 같은 검증·변환 경로로 **복사**하고 하위 폴더는 라이브러리 폴더가 된다. 링크는 따라가지 않는다. 원본 폴더는 바꾸지 않는다. 작업으로 실행되며 진행 상태와 건너뛴 파일의 이유를 돌려준다.
- **Google Drive:** Google Drive 데스크톱 앱이 만든 로컬 폴더(`~/Library/CloudStorage/GoogleDrive-<계정>/내 드라이브` 또는 `My Drive`)에 파일을 복사할 뿐이다. Drive API 호출, 업로드, 공유는 없고 동기화는 데스크톱 앱이 한다. 내보낸 영상은 MP4와 SRT, 편집본은 프로젝트 JSON과 OTIO를 `Cutroom/<제목>/`에 넣는다. 같은 이름이 있으면 덮어쓰지 않고 ` (2)`를 붙이며 복사 뒤 파일 크기를 확인한다. 브라우저에는 계정 이메일과 절대 경로를 보내지 않는다(가려진 이름과 불투명 ID, Drive 기준 상대 경로만). 계정이 여러 개면 선택해야 한다.

| 경로 | 요청 → 응답 |
| --- | --- |
| `GET /editor/folders` | `{folders:[{path,name,depth,count,total}]}` |
| `POST /editor/folders` | `{path}` → 201(새로 만듦) 또는 200, `{created,path,folders}` |
| `PATCH /editor/folders` | `{from,to}` → `{from,to,moved,folders}` (하위 폴더와 항목 포함) |
| `DELETE /editor/folders?path=` | `{deleted,folders}`, 비어 있지 않으면 409 |
| `POST /editor/assets/move` | `{assetIds,folder}` → `{assets,folders}` (`folder:""`는 최상위) |
| `POST /editor/assets?name=&folder=` | 업로드할 때 폴더 지정(선택) |
| `POST /editor/library/imports` | `{path,folder?}` → 202 작업 |
| `GET /editor/library/imports/:id` | `{id,status,total,done,current?,report:{imported,skipped:[{name,reason}],more?}}` |
| `GET /editor/drive/status` | `{mounts:[{id,label,available}]}` |
| `POST /editor/drive/copy` | `{renderId \| projectId, mountId?, folder?}` → `{mount:{id,label},folder,files:[{name,path,bytes}]}` |

## 문제가 생기면

- **도구를 찾지 못함:** 로컬 서버를 띄우는 환경에서 `ffmpeg -version`과 `ffprobe -version`을 확인한다. 설치 후 PATH를 반영해 서버를 다시 시작한다. 이 구현은 FFmpeg 9.1에서 검증했으며 `libx264`, `aac`, `drawtext`, `scale`의 `reset_sar` 및 파일로 필터 그래프 읽기 기능이 필요하다. 한글 글꼴은 macOS의 Apple SD Gothic Neo, Linux의 Noto Sans CJK KR를 사용한다.
- **파일을 읽지 못함:** 파일이 로컬 플레이어에서 끝까지 재생되는지 확인한다. 다른 파일도 실패하면 FFmpeg 설치를 확인하고, 특정 파일만 실패하면 H.264/AAC MP4로 변환하거나 길이·해상도를 줄여 다시 가져온다.
- **저장 실패:** 서버 계정이 편집 데이터 폴더를 읽고 쓸 수 있는지, 디스크가 연결되어 있고 공간이 충분한지 확인한다. 백업이나 복구가 필요하면 개별 MP4만이 아니라 프로젝트와 미디어가 들어 있는 편집 데이터 폴더를 함께 보관한다.
- API는 실패 원인을 한국어와 안정적인 오류 코드로 제공한다. 문의할 때는 오류 코드와 실패 단계(가져오기/내보내기)를 알려 주면 된다. 원본 파일 경로, 환경변수 값이나 FFmpeg 명령 전체를 공유할 필요는 없다.
