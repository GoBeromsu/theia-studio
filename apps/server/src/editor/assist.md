# Cutroom: local edit proposals

`POST /editor/assist` returns `{project,summary,details,engine}`. It never saves the project; review and apply the proposal in the editor. `timeMs` and explicit ranges are **sequence** milliseconds, even when targeting a selected `clipId`. Existing captions remain tied to their original source frames.

**No language model required:** `앞 2초 잘라줘`, `마지막 1.5초 삭제`, `2초부터 4초까지 삭제` / `delete from 2s to 4s`, `split here`, `3초에서 분할`, `현재 위치에 "안녕하세요" 자막 추가`. Interval deletion ripples later clips and captions. If a clip is selected, the complete interval must be inside it; removing the entire target is refused. `silence` uses FFmpeg and `captions` uses an installed local Whisper model; neither uses the LLM planner.

## Opt in to a local model

Use a trusted local-only LM Studio or Ollama server with an already installed model that supports structured output. Set **both** variables in the Cutroom server process environment, then restart Cutroom. Example; replace the model ID with the exact identifier in your own local server:

```sh
export CUTROOM_LOCAL_LLM=ollama       # or lmstudio
export CUTROOM_LOCAL_MODEL=qwen3:8b   # example only; nothing is downloaded
```

With either variable absent, no model request is made. Recognized commands always run deterministically, including their validation failures. For the remaining edit instructions the only permitted destinations are `http://127.0.0.1:1234/v1/chat/completions` (`lmstudio`) and `http://127.0.0.1:11434/v1/chat/completions` (`ollama`). No redirects, proxies, tools, API keys, model discovery, pull, CLI launch or remote fallback. Keep the local model server itself in offline/local mode, not behind an upstream model proxy. To disable, unset either variable and restart the Cutroom server.

**Example prompt** (전체 시퀀스): `마지막 클립을 맨 앞으로 옮기고, 편집 후 0초에 "오프닝" 자막을 1초 동안 넣어줘.`

The planner receives the command with quoted literals replaced by placeholders, the scoped playhead and up to 80 anonymous clip aliases with sequence start/end times. Project title, asset/clip names, original IDs, existing captions, media bytes, and file paths are not included. The model returns JSON only: `{ "ops": [...] }`. Valid operations: `trim_front`, `trim_back`, `delete_range`, `split`, `add_caption` (a reference to the user's quoted text), and `move_clip` (whole sequence only; `beforeId:null` moves to end). For multi-step requests, timestamps refer to the timeline **after** preceding steps. No new files or assets; no publishing. Each step appears in the proposal; one invalid/out-of-scope step or more than five steps rejects the entire plan. `ops:[]` means unsupported.

Planner tests use an injected transport and a test-owned loopback HTTP stub (the HTTP test skips if both ports are occupied). They never call a running user LLM. FFmpeg and locally cached Whisper are exercised separately with real audio.
