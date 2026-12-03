# 008 c3-codex-shell-runtime-roots-subagents

- Requested by: WS2
- Contract(s): C3 (`schemas/worker.schema.json` WorkerSandbox description, `src/worker.ts` WorkerAdapter doc comment and header), `docs/plan.md` 4.3 C3 "아직 잠정" and 4.5 rules 7 and 8
- Affected workstreams: WS2 (built to this already), WS1 (only if the orchestrator picks option B in item 2), orchestrator (plan wording)
- Provisional contract settled: C3, the codex sub-agent inheritance item

## Reason

WS2 built `packages/workers` to the change 001 recipe and ran it against the real CLIs (`codex-cli 0.169.0`, `claude 2.1.323`, 2026-11-14). The evidence is in `packages/workers/evidence/` and is produced by `pnpm --filter @studio/workers test:live`. Four findings touch the contract text.

1. **The S7 `worker` profile as written breaks `apply_patch`.** S7 checked writes with a shell (`echo > file`), not with codex's own file tool.
   - With `{":minimal"="read", ":workspace_roots"={"."="write"}, ...}`, every `apply_patch` in `codex exec` ended with a `file_change` item of status `failed` ("Failed to write file .../out.txt"). This happened with and without the `/tmp` denies and with an absolute write root.
   - Controls in the same work folder: `-c default_permissions=":workspace"` and `{":root"="read", ...}` both wrote the file. So the profile was missing a read, not a write.
   - `apply_patch` re-runs the codex binary inside the sandbox. Adding `"/opt/homebrew/bin"="read"` (the launcher folder on PATH) and `"/opt/homebrew/Caskroom/codex/0.169.0"="read"` (the install folder of the resolved binary) fixed it. With only the binary file and the install folder readable it still failed.
   - The deterministic probe of the adapter's final profile (`evidence/live-codex-profile.json`, `codex sandbox`, no model) still blocks the secrets folder, `~/.codex/auth.json`, `~/.claude`, `~/Library/Keychains`, the keychain secret, `~/Documents`, writes outside the work folder and the three AC20 hosts. The work folder stays writable, and a read root is readable but not writable.
2. **`sandbox.shell: false` cannot mean "no shell" for codex without making codex useless.**
   - With `--disable shell_tool --disable unified_exec`, `exec_command` and `write_stdin` disappear from the session tool list. `apply_patch` and `view_image` stay, but no tool can read a file.
   - A smoke call asked to read `./input.txt` returned `"firstWord": "Unavailable: no file-reading tool is available."`.
   - The S1/S7 recipe that change 001 froze never disabled the shell, and S7's codex results were measured with the shell present and confined by the profile.
   - So the adapter keeps the shell for codex and confines it with the `worker` profile (network off, reads limited to `:minimal` + work folder + read roots + the runtime folders from item 1, `denyRead` denied, `/tmp` and `$TMPDIR` denied). It does not map `shell` to a codex switch.
   - This conflicts with the wording of 4.5 rule 8 ("작업자는 셸과 네트워크가 없다") and with the WorkerSandbox `shell` description ("Whether the worker gets a shell tool").
3. **Sub-agents inherit the profile (was provisional).**
   - The test (`evidence/live-codex-subagent.json`) asks the codex worker to `collaboration.spawn_agent` one sub-agent that runs a probe script. The parent session has 0 `command_execution` items, so the probe ran in the sub-agent.
   - The sub-agent's probe read: secrets BLOCKED, `~/.codex/auth.json` BLOCKED, keychain folder BLOCKED, `~/Documents` BLOCKED, write outside BLOCKED, write in the work folder ALLOWED, `www.googleapis.com` BLOCKED.
   - A first manual run also showed the sub-agent rollout (`source.subagent.thread_spawn.parent_thread_id` = the parent) with a `turn_context.permission_profile` that holds the same deny entries.
4. **Codex's real tool list is in the session rollout.** Codex has no init event, but the rollout's `response_item` of type `additional_tools` lists the tools given to the model. That covers the namespaces, plus the code-mode nested tools as `declare const tools: { <name>(` blocks. The adapter checks this list for `mcp__`, `web`, `browser` and `computer`, next to the canary self-report. With the S1 switches the list was `functions.{exec,wait,request_user_input,request_user_input_async}`, `tools.{apply_patch,exec_command,write_stdin,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource,view_image,clock__curr_time}` and `collaboration.{followup_task,interrupt_agent,list_agents,send_message,spawn_agent,wait_agent}`.

## Proposed change

1. **`src/worker.ts` doc comment and the WorkerSandbox description.**
   - Today the codex recipe reads "S1 switches + the S7 `worker` permission profile + web_search disabled".
   - Add: "the profile also opens for reading the folder of the codex launcher on PATH and the install folder of the resolved binary (`dirname(dirname(realpath(bin)))`), which `apply_patch` needs".
   - Add: "the adapter reports `capabilities.sandbox = false` if one of those folders is `/`, the home folder or an ancestor of it, or overlaps a mandatory denyRead entry".
2. **The `shell` field.** The orchestrator picks one:
   - **A (what WS2 built).** `shell` is honoured by claude-cli only. A codex worker always has a shell, confined by the `worker` profile. Reword WorkerSandbox `shell` to "Whether a claude-cli worker gets a shell tool. codex-cli always has its profile-confined shell, because codex has no other way to read files". Reword plan 4.5 rule 8 to "claude 작업자는 셸이 없고, codex 작업자의 셸은 worker 프로필 안에 갇힌다. 둘 다 네트워크가 없다".
   - **B.** A codex shell is not acceptable. Then codex-cli must report `capabilities.sandbox = false`, the engine cannot use it, and AC5 (a verify adapter other than the work adapter) needs another adapter (an `api-*` adapter, or claude-cli with a different model, which the AC5 wording would have to allow).
3. **Settle sub-agent inheritance.** Remove "whether codex sub-agents (`collaboration.*`) inherit the sandbox" from the PROVISIONAL lists in `worker.schema.json`, `src/worker.ts` and plan 4.3 C3 / 4.5 rule 7. Replace it with "sub-agents run under the same `worker` profile (WS2, change 008)".
4. **The codex self-check sentence in `src/worker.ts`.** Add: "and the session rollout's `additional_tools` list must not contain them either".

Still provisional after this change:
- the shape of a rate-limited call. Only `status: "allowed"` was observed, for claude (`seven_day`, `usedPercent` 48) and codex (`10080m`, 2%).
- the `studio-worker` OS user.

## Compatibility

- WS2: already built to items 1, 3, 4 and option A of item 2 (`packages/workers/src/codex-cli.ts`). Option B would make `CodexCliAdapter.capabilities.sandbox` false.
- WS1: nothing under option A. Under option B, `verify_adapter` cannot default to `codex-cli`.
- No schema shape changes. Descriptions and doc comments only, so `pnpm gen` changes only description text.

## Status

Accepted in part. Applied in `7c492c7`.

- Items 1, 3 and 4 applied: the profile opens the launcher folder and the install folder (`dirname(dirname(realpath(bin)))`); sub-agents (`collaboration.*`) run under the same `worker` profile and are no longer provisional; the rollout `additional_tools` check is documented.
- Item 2 (the codex `shell` option, A or B): **open**, deferred to IC2 by the orchestrator. Plan 4.5 rule 8 is unchanged. Recorded in `docs/IC1.md`.
- Still provisional: the rate-limited call shape and the `studio-worker` OS user (deferred to wave 2).
- Notified: WS2, WS1.
