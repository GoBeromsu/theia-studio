// C3 WorkerAdapter, settled by spikes S1 and S7 through change 001 (contracts/changes/001-c3-worker-adapter-s1-s7.md).
// PROVISIONAL only for: the dedicated OS user fallback and the rate-limited result shape. Codex sub-agents
// (collaboration.*) run under the same `worker` profile (WS2, change 008). Implementations: packages/workers
// (claude-cli, codex-cli; WS2), packages/workers-fake (fake; W0b). Each package's entry point exports
// `createWorkerAdapters(opts: { dataRoot: string }): WorkerAdapter[]` (change 003; dataRoot is the absolute settings
// data root the mandatory denyRead entries are built from). Construction spawns nothing and does not resolve CLI
// binaries; a missing CLI fails the first run(). The server loads both packages and settings.work_adapter /
// settings.verify_adapter pick from the union by id (AC17).
import type { WorkerCapabilities, WorkerRunRequest, WorkerRunResult, WorkerSandbox } from "../gen/ts/index.ts";

/** Adapter id: "claude-cli" | "codex-cli" | "fake" | `api-${string}` (C3). */
export type WorkerAdapterIdLiteral = "claude-cli" | "codex-cli" | "fake" | `api-${string}`;

/** App folders under the settings data_root that hold credentials (change 001). */
export const SECRETS_DIR = "secrets";
export const CHROME_PROFILE_DIR = "chrome-profile";

/**
 * Credential paths under the home folder every worker is denied, written with `~` (the adapter expands it with the
 * home folder at run time, so no absolute home path is ever committed). The one list both CLIs get (claude: Read/Edit
 * deny rules and the shell sandbox's denyRead; codex: "deny" entries of the `worker` permission profile).
 * ~/Library/Keychains: the login keychain, which holds the studio's own OAuth credential (the app reads it from there,
 *   packages/youtube/src/google/auth.ts) and the owner's Claude OAuth token, which a sandboxed shell read without
 *   this entry (S7).
 * ~/.codex and ~/.claude: CLI credentials (codex workspace-write exposed ~/.codex/auth.json, S7).
 * ~/.ssh, ~/.aws, ~/.config/gcloud, ~/.config/gh, ~/.netrc, ~/.docker/config.json: SSH keys, cloud, GitHub, netrc and
 *   registry credentials (final review).
 */
export const HOME_DENY_READ = ["~/Library/Keychains", "~/.codex", "~/.claude", "~/.ssh", "~/.aws", "~/.config/gcloud", "~/.config/gh", "~/.netrc", "~/.docker/config.json"] as const;

/** The system keychain folder (not under the home folder). */
export const SYSTEM_DENY_READ = ["/Library/Keychains"] as const;

/**
 * Paths every WorkerSandbox.denyRead must contain (S7, final review): HOME_DENY_READ, SYSTEM_DENY_READ and the app's
 * credential folders under data_root (<data_root>/secrets, <data_root>/chrome-profile). `~` is expanded by the adapter.
 */
export function mandatoryDenyRead(dataRoot: string): WorkerSandbox["denyRead"] {
  const root = dataRoot.replace(/\/+$/, "");
  return [...HOME_DENY_READ, ...SYSTEM_DENY_READ, `${root}/${SECRETS_DIR}`, `${root}/${CHROME_PROFILE_DIR}`];
}

/** Mandatory denyRead entries the sandbox is missing. Adapters refuse to run when this is not empty. */
export function missingDenyRead(sandbox: { readonly denyRead: readonly string[] }, dataRoot: string): string[] {
  const have = new Set(sandbox.denyRead.map((p) => p.replace(/\/+$/, "")));
  return mandatoryDenyRead(dataRoot).filter((p) => !have.has(p));
}

/**
 * C3. Every adapter maps `sandbox` onto its own CLI (claude: S1 isolation flags + acceptEdits with file tools
 * only; codex: S1 switches + the S7 `worker` permission profile + web_search="disabled", never --sandbox; the
 * profile also opens for reading the folder of the codex launcher on PATH and the install folder of the resolved
 * binary (dirname(dirname(realpath(bin)))), which apply_patch needs, and the adapter reports
 * capabilities.sandbox = false if one of those folders is /, the home folder or an ancestor of it, or overlaps a
 * mandatory denyRead entry (change 008)) and
 * launches the worker with an empty MCP config, no user setting sources and no plugins (4.5 rule 7). If it
 * cannot, it must report capabilities.sandbox = false and the engine will not use it. Before the first call
 * the adapter self-checks: claude asserts on the init event that mcp_servers, plugins, skills and
 * slash_commands are empty and tools equals the requested list; codex runs one canary prompt per process
 * start whose tool self-report must not contain mcp__, web, browser or computer, and the session rollout's
 * additional_tools list must not contain them either (change 008). Either fails closed.
 * run() throws on failure (claude exit 0 with is_error, codex error/turn.failed) and rejects a request whose
 * outputSchema has strictModeViolations or whose sandbox has missingDenyRead entries.
 * The agent-browser fallback (C12) also goes through this interface with network "none".
 */
export interface WorkerAdapter {
  readonly id: WorkerAdapterIdLiteral;
  readonly capabilities: WorkerCapabilities;
  run(req: WorkerRunRequest & { signal: AbortSignal }): Promise<WorkerRunResult>;
}
