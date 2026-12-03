// IC3 preflight (docs/briefs/ic3-prep.md step 1). Fails fast with a plain message and prints nothing secret: no
// token, no credential field, no absolute home path, no channel id. Every outside effect is a dependency, so `pnpm
// ic3 --fake` runs these checks against stubs and the unit tests drive the real branches with `security` and HTTP
// stubbed (apps/server/test/ic3-preflight.test.ts).
import { spawn, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_KEYCHAIN_ITEM, readKeychainSecret, type KeychainItem, type SecretReader } from "@studio/youtube/google/auth";
import type { FetchLike } from "@studio/youtube/google/client";
import { claudeSettings } from "../../../packages/workers/src/claude-cli.ts";
import { probeRecording, type RecordingProbe } from "./source.ts";

export type LineStatus = "PASS" | "FAIL" | "WARN";

export interface PreflightLine {
  check: "bstack" | "keychain" | "scopes" | "tools" | "recording";
  status: LineStatus;
  detail: string;
}

/** A Claude Code settings source the worker CLIs start with: a display name (never an absolute home path) and its JSON text, or null when absent. */
export interface SettingsSource {
  display: string;
  text: string | null;
}

export interface PreflightDeps {
  /** True when this is a stub run (`--fake`); every line says so. */
  stub: boolean;
  settingsSources(): Promise<SettingsSource[]>;
  /** `security find-generic-password -s <service> -a <account>` without -w: presence only. */
  keychainItemExists(item: KeychainItem): Promise<boolean>;
  /** The keychain secret, held in memory for one refresh and never printed. */
  readSecret: SecretReader;
  fetch: FetchLike;
  /** Runs `<tool> -version`: the first output line, or an error message when it cannot run or exits non-zero. */
  toolVersion(tool: "ffmpeg" | "ffprobe"): { ok: true; version: string } | { ok: false; error: string };
  probeRecording(path: string): RecordingProbe;
}

export const SCOPE_PREFIX = "https://www.googleapis.com/auth/";
export const FORCE_SSL = `${SCOPE_PREFIX}youtube.force-ssl`;
export const ANALYTICS = `${SCOPE_PREFIX}yt-analytics.readonly`;
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";

/** `~/…` for paths under the home folder, so no absolute home path is printed. */
export function displayPath(path: string, home = homedir()): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

/**
 * The settings the worker CLIs start with. claude-cli passes `--setting-sources ""` and its own `--settings` JSON
 * (packages/workers/src/claude-cli.ts), so only that JSON and the managed policy file apply to a worker; the user and
 * project files are read too, because IC3 runs with the bstack plugin off everywhere (plan 9 step 4, AC1c).
 */
export function realSettingsSources(repoRoot: string, home = homedir()): () => Promise<SettingsSource[]> {
  return async () => {
    const flag = claudeSettings({ shell: false, writeRoot: "/ic3/preflight", readRoots: [], denyRead: [] });
    const files = [
      "/Library/Application Support/ClaudeCode/managed-settings.json",
      join(home, ".claude", "settings.json"),
      join(home, ".claude", "settings.local.json"),
      join(repoRoot, ".claude", "settings.json"),
      join(repoRoot, ".claude", "settings.local.json"),
    ];
    const out: SettingsSource[] = [{ display: "claude-cli --settings (packages/workers/src/claude-cli.ts claudeSettings)", text: JSON.stringify(flag) }];
    for (const f of files) {
      let text: string | null = null;
      try {
        text = await readFile(f, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      out.push({ display: f.startsWith(`${repoRoot}/`) ? `<repo>/${f.slice(repoRoot.length + 1)}` : displayPath(f, home), text });
    }
    return out;
  };
}

/** Presence of the keychain item: `security find-generic-password` without -w prints attributes only; its output is discarded. */
export function securityItemExists(bin = "/usr/bin/security"): (item: KeychainItem) => Promise<boolean> {
  return (item) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, ["find-generic-password", "-s", item.service, "-a", item.account], { stdio: "ignore" });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve(true);
        else if (code === 44) resolve(false);
        else reject(new Error(`security find-generic-password exited ${code ?? "by signal"}`));
      });
    });
}

/** `<tool> -version` through spawnSync: "could not run" when the binary cannot be spawned (not installed, not on PATH). */
export function toolVersion(tool: "ffmpeg" | "ffprobe"): { ok: true; version: string } | { ok: false; error: string } {
  const r = spawnSync(tool, ["-version"], { encoding: "utf8" });
  if (r.error) return { ok: false, error: `${tool} could not run: ${r.error.message}` };
  if (r.status !== 0) return { ok: false, error: `${tool} -version exited ${r.status ?? "by signal"}` };
  return { ok: true, version: r.stdout.split("\n")[0]!.replace(/ Copyright.*$/, "").trim() };
}

export function realPreflightDeps(repoRoot: string): PreflightDeps {
  return {
    stub: false,
    settingsSources: realSettingsSources(repoRoot),
    keychainItemExists: securityItemExists(),
    readSecret: readKeychainSecret,
    fetch: (input, init) => fetch(input, init),
    toolVersion,
    probeRecording,
  };
}

/** No settings source enables a plugin whose id names bstack. Reports each file and key it looked at. */
export async function checkBstack(sources: SettingsSource[]): Promise<PreflightLine> {
  const enabled: string[] = [];
  const off: string[] = [];
  const present: string[] = [];
  for (const s of sources) {
    if (s.text === null) continue;
    present.push(s.display);
    let parsed: unknown;
    try {
      parsed = JSON.parse(s.text);
    } catch {
      return { check: "bstack", status: "FAIL", detail: `${s.display} is not valid JSON, so whether it enables bstack is unknown` };
    }
    const plugins = (parsed as { enabledPlugins?: unknown }).enabledPlugins;
    if (plugins === null || typeof plugins !== "object") continue;
    for (const [id, value] of Object.entries(plugins as Record<string, unknown>)) {
      if (!/bstack/i.test(id)) continue;
      const key = `${s.display} enabledPlugins["${id}"]`;
      if (value === false) off.push(`${key} = false`);
      else enabled.push(`${key} = ${JSON.stringify(value)}`);
    }
  }
  if (enabled.length > 0) return { check: "bstack", status: "FAIL", detail: `bstack is enabled: ${enabled.join("; ")}. Set it to false (or remove the key) and run again` };
  const offText = off.length > 0 ? `; switched off: ${off.join("; ")}` : "";
  return { check: "bstack", status: "PASS", detail: `no enabled bstack plugin in ${present.length} settings source(s) read (${present.join(", ")})${offText}` };
}

interface StoredCredential {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  token_uri?: string;
}

/** Scope names (the part after .../auth/) granted to a fresh access token: in-memory refresh, then tokeninfo. */
export async function grantedScopes(deps: Pick<PreflightDeps, "readSecret" | "fetch">, item: KeychainItem = DEFAULT_KEYCHAIN_ITEM): Promise<string[]> {
  let cred: Partial<StoredCredential>;
  try {
    cred = JSON.parse(await deps.readSecret(item)) as Partial<StoredCredential>;
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`keychain item service=${item.service} is not JSON`);
    throw err;
  }
  const missing = (["client_id", "client_secret", "refresh_token"] as const).filter((k) => typeof cred[k] !== "string" || cred[k] === "");
  if (missing.length > 0) throw new Error(`keychain item service=${item.service} lacks ${missing.join(", ")}`);
  const res = await deps.fetch(cred.token_uri ?? DEFAULT_TOKEN_URI, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: cred.client_id!, client_secret: cred.client_secret!, refresh_token: cred.refresh_token! }).toString(),
  });
  if (!res.ok) {
    let reason = "";
    try {
      reason = ((await res.json()) as { error?: string }).error ?? "";
    } catch {
      // keep empty
    }
    throw new Error(`OAuth refresh failed with HTTP ${res.status}${reason ? ` (${reason})` : ""}`);
  }
  const token = ((await res.json()) as { access_token?: string }).access_token;
  if (!token) throw new Error("OAuth refresh answer has no access token");
  // The documented form: GET tokeninfo?access_token=…. The URL carries the token, so it is never printed or logged:
  // a failure reports only the HTTP status or the error class, never the URL or the fetch error message.
  let info: Response;
  try {
    info = await deps.fetch(`${TOKENINFO_URL}?${new URLSearchParams({ access_token: token }).toString()}`, { method: "GET" });
  } catch (err) {
    throw new Error(`tokeninfo request failed (${err instanceof Error ? err.name : "error"})`);
  }
  if (!info.ok) throw new Error(`tokeninfo failed with HTTP ${info.status}`);
  const scope = ((await info.json()) as { scope?: string }).scope;
  if (typeof scope !== "string") throw new Error("tokeninfo answer has no scope");
  return scope.split(/\s+/).filter(Boolean).map((s) => (s.startsWith(SCOPE_PREFIX) ? s.slice(SCOPE_PREFIX.length) : s));
}

export async function checkKeychain(deps: Pick<PreflightDeps, "keychainItemExists">, item: KeychainItem = DEFAULT_KEYCHAIN_ITEM): Promise<PreflightLine> {
  const where = `keychain item service=${item.service} account=${item.account}`;
  try {
    return (await deps.keychainItemExists(item))
      ? { check: "keychain", status: "PASS", detail: `${where} exists (presence only, secret not read by this check)` }
      : { check: "keychain", status: "FAIL", detail: `${where} not found; put the OAuth credential there first (plan 5.2 step 2)` };
  } catch (err) {
    return { check: "keychain", status: "FAIL", detail: `${where}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** youtube.force-ssl and yt-analytics.readonly are both required (the server's KeychainOAuth refuses a token without either). */
export async function checkScopes(deps: Pick<PreflightDeps, "readSecret" | "fetch">, item: KeychainItem = DEFAULT_KEYCHAIN_ITEM): Promise<PreflightLine[]> {
  let scopes: string[];
  try {
    scopes = await grantedScopes(deps, item);
  } catch (err) {
    return [{ check: "scopes", status: "FAIL", detail: err instanceof Error ? err.message : String(err) }];
  }
  const names = `granted scopes: ${scopes.join(" ") || "(none)"}`;
  const short = (s: string) => s.slice(SCOPE_PREFIX.length);
  const lines: PreflightLine[] = [
    scopes.includes(short(FORCE_SSL))
      ? { check: "scopes", status: "PASS", detail: `${short(FORCE_SSL)} present; ${names}` }
      : { check: "scopes", status: "FAIL", detail: `${short(FORCE_SSL)} missing; ${names}` },
  ];
  lines.push(
    scopes.includes(short(ANALYTICS))
      ? { check: "scopes", status: "PASS", detail: `${short(ANALYTICS)} present` }
      : {
          check: "scopes",
          status: "FAIL",
          detail: `${short(ANALYTICS)} missing: the server's KeychainOAuth refuses a token without it (packages/youtube/src/google/auth.ts REQUIRED_SCOPES), so the run would stop at its first YouTube request. Re-consent with both scopes (${short(FORCE_SSL)} and ${short(ANALYTICS)}), store the new credential in the keychain item and run again`,
        },
  );
  return lines;
}

export function checkRecording(deps: Pick<PreflightDeps, "probeRecording">, path: string, shown = displayPath(path)): PreflightLine {
  try {
    const p = deps.probeRecording(path);
    const files = p.files.map((f) => `${p.kind === "cleanshot" ? `${f.name}: ` : ""}sha256 ${f.sha256}, ${(f.duration_ms / 1000).toFixed(1)} s`).join("; ");
    return { check: "recording", status: "PASS", detail: `${p.kind === "cleanshot" ? "CleanShot folder" : "video file"} ${shown}: ${files}` };
  } catch (err) {
    return { check: "recording", status: "FAIL", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** ffmpeg and ffprobe both run (source preparation needs both). */
export function checkTools(deps: Pick<PreflightDeps, "toolVersion">): PreflightLine {
  const results = (["ffmpeg", "ffprobe"] as const).map((t) => deps.toolVersion(t));
  const errors = results.flatMap((r) => (r.ok ? [] : [r.error]));
  if (errors.length > 0) return { check: "tools", status: "FAIL", detail: `${errors.join("; ")}; install ffmpeg (it ships ffprobe) and put both on PATH` };
  return { check: "tools", status: "PASS", detail: results.map((r) => (r.ok ? r.version : "")).join("; ") };
}

/** All preflight lines, in order; the caller stops on any FAIL. */
export async function runPreflight(deps: PreflightDeps, recording: string, shown = displayPath(recording)): Promise<PreflightLine[]> {
  const lines: PreflightLine[] = [];
  lines.push(await checkBstack(await deps.settingsSources()));
  const keychain = await checkKeychain(deps);
  lines.push(keychain);
  if (keychain.status === "PASS") lines.push(...(await checkScopes(deps)));
  else lines.push({ check: "scopes", status: "FAIL", detail: "not checked: the keychain item is missing" });
  lines.push(checkTools(deps));
  lines.push(checkRecording(deps, recording, shown));
  if (deps.stub) for (const l of lines) if (l.check !== "recording" && l.check !== "tools") l.detail = `(stub) ${l.detail}`;
  return lines;
}

/**
 * The `--fake` stubs: settings with bstack switched off, a present keychain item and a token answering both
 * scopes. The tool check and the recording are real (the 60 s fixture). Nothing here reads the keychain, a token
 * file or the network.
 */
export function stubPreflightDeps(): PreflightDeps {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  return {
    stub: true,
    settingsSources: async () => [
      { display: "claude-cli --settings (packages/workers/src/claude-cli.ts claudeSettings)", text: JSON.stringify(claudeSettings({ shell: false, writeRoot: "/ic3/preflight", readRoots: [], denyRead: [] })) },
      { display: "~/.claude/settings.json", text: JSON.stringify({ enabledPlugins: { "bstack@bstack": false } }) },
    ],
    keychainItemExists: async () => true,
    readSecret: async () => JSON.stringify({ client_id: "stub-client", client_secret: "stub-secret", refresh_token: "stub-refresh" }),
    fetch: async (input) =>
      input.startsWith(`${TOKENINFO_URL}?`) ? json({ scope: `${FORCE_SSL} ${ANALYTICS}` }) : json({ access_token: "stub-access", expires_in: 3600, scope: `${FORCE_SSL} ${ANALYTICS}` }),
    toolVersion,
    probeRecording,
  };
}
