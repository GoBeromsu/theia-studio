# Cutroom: local edit proposals

`POST /editor/assist` returns `{project,summary,details,engine}`. It never saves the project; review and apply the proposal in the editor. `timeMs` and explicit ranges are **sequence** milliseconds, even when targeting a selected `clipId`. Existing captions remain tied to their original source frames.

**No language model required:** `앞 2초 잘라줘`, `마지막 1.5초 삭제`, `2초부터 4초까지 삭제` / `delete from 2s to 4s`, `split here`, `3초에서 분할`, `현재 위치에 "안녕하세요" 자막 추가`. Interval deletion ripples later clips and captions. If a clip is selected, the complete interval must be inside it; removing the entire target is refused. `silence` uses FFmpeg and `captions` uses an installed local Whisper model; neither uses the LLM planner.

## Opt in to a local model (no subscription)

This optional branch uses the selected embedded SDK (Senpi by default; stock Pi when explicitly selected). Grammar matches and their validation errors, silence detection and transcription never start the SDK. Production orders also use native workers but are separate jobs.

Set **one exact installed local model** in the Theia server environment, then restart the server you own. For Ollama use `THEIA_OLLAMA_MODEL`; for LM Studio use `THEIA_LMSTUDIO_MODEL`. With two pins, explicitly set `THEIA_NATIVE_DEFAULT=ollama-local` or `lmstudio-local`. Example:

```sh
export THEIA_OLLAMA_MODEL='YOUR_INSTALLED_MODEL_ID'
pnpm theia start
```

The older **local-only** `CUTROOM_LOCAL_LLM=ollama|lmstudio` plus `CUTROOM_LOCAL_MODEL` pair is still accepted by this planner, not by the rest of the editor. A lone legacy setting without native configuration does not enable inference. Mixed configurations must identify the same model/provider unambiguously. To disable generative command planning, remove its native pins/default and any legacy pair when restarting; deterministic commands still work.

Theia lists the selected server's local models, then sends one structured request only if the pin matches. LM Studio uses 127.0.0.1:1234 (`/v1/models`, `/v1/chat/completions`); Ollama uses 127.0.0.1:11434 (`/api/tags`, `/api/chat`). No redirect, proxy, model-side tools, account, download or CLI. Keep the local daemon offline; another program's forwarding rules are outside Theia's control. The model gets an output limit of 900 tokens, and the host rejects replies above 32 KiB.

Theia first reads the anonymized edit scope using `read_edit_evidence`, then lets the selected local model make **one** structured decision. The terminal `submit_proposal` tool validates the whole plan and creates a preview in memory. These are two local tool dispatches, **not** two model requests. The returned `engine` still identifies the local provider/model. The route never writes an agent journal or project; reopening the editor does not resubmit a command. Closing the requesting client cancels in-flight work. The whole generative request has a 45-second deadline. If the pinned SDK is missing, the request fails before contacting the model.

**Example prompt** (전체 시퀀스): `마지막 클립을 맨 앞으로 옮기고, 편집 후 0초에 "오프닝" 자막을 1초 동안 넣어줘.`

The planner receives the command with quoted literals replaced by placeholders, the scoped playhead and up to 80 anonymous clip aliases with sequence start/end times. Project title, asset/clip names, original IDs, existing captions, media bytes, and file paths are not included. The model returns JSON only: `{ "ops": [...] }`. Valid operations: `trim_front`, `trim_back`, `delete_range`, `split`, `add_caption` (a reference to the user's quoted text), and `move_clip` (whole sequence only; `beforeId:null` moves to end). For multi-step requests, timestamps refer to the timeline **after** preceding steps. No new files or assets; no publishing. Each step appears in the proposal; one invalid/out-of-scope step or more than five steps rejects the entire plan. `ops:[]` means unsupported.

Planner tests use injected responses and test-owned loopback servers. Direct native planner tests exercise the real SDK on an intercepted socket pointed at an ephemeral fixture; the separate fixed-port HTTP smoke refuses occupied ports. They never call a running user LLM. FFmpeg and locally cached Whisper are exercised separately with real audio.
