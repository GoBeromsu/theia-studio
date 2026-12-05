// `pnpm ic3` preflight: the real branches with the settings files, `security` and HTTP stubbed. No test reads the
// keychain, a token file or the network.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { recordingFixture } from "./recording-fixture.ts";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "@studio/youtube/google/client";
import {
  ANALYTICS,
  FORCE_SSL,
  TOKENINFO_URL,
  checkBstack,
  checkKeychain,
  checkRecording,
  checkScopes,
  checkTools,
  displayPath,
  realSettingsSources,
  runPreflight,
  securityItemExists,
  stubPreflightDeps,
  toolVersion,
  type PreflightDeps,
} from "../ic3/preflight.ts";
import { probeRecording } from "../ic3/source.ts";

const recording = recordingFixture();
const SECRET = JSON.stringify({ client_id: "cid-123", client_secret: "csecret-456", refresh_token: "rtoken-789" });
const ITEM = { service: "youtube-agent-studio", account: "youtube-oauth" };

/** HTTP stub: the token endpoint answers `token`, tokeninfo answers `scope`; every request is kept. */
function google(opts: { scope?: string; tokenStatus?: number; tokenError?: string; tokeninfoThrows?: boolean }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith(`${TOKENINFO_URL}?`) && opts.tokeninfoThrows) throw new TypeError(`fetch failed for ${url}`);
    if (url.startsWith(`${TOKENINFO_URL}?`)) return Response.json(opts.scope === undefined ? {} : { scope: opts.scope });
    if (opts.tokenStatus && opts.tokenStatus !== 200) return Response.json({ error: opts.tokenError ?? "x" }, { status: opts.tokenStatus });
    return Response.json({ access_token: "access-abc", expires_in: 3600 });
  };
  return { fetch, calls };
}

describe("bstack is off in every settings source", () => {
  it("passes when no source enables bstack and names each file and switched-off key", async () => {
    const line = await checkBstack([
      { display: "claude-cli --settings", text: JSON.stringify({ enabledPlugins: { "cc-plugin-telemetry@builtin": false } }) },
      { display: "~/.claude/settings.json", text: JSON.stringify({ enabledPlugins: { "bstack@bstack": false, "other@x": true } }) },
      { display: "<repo>/.claude/settings.json", text: null },
    ]);
    expect(line.status).toBe("PASS");
    expect(line.detail).toContain('~/.claude/settings.json enabledPlugins["bstack@bstack"] = false');
    expect(line.detail).toContain("2 settings source(s)");
  });

  it("fails naming the file and key when a source enables bstack", async () => {
    const line = await checkBstack([
      { display: "~/.claude/settings.json", text: JSON.stringify({ enabledPlugins: { "bstack@bstack": true } }) },
      { display: "/Library/Application Support/ClaudeCode/managed-settings.json", text: JSON.stringify({ enabledPlugins: { "BStack@market": "1.0" } }) },
    ]);
    expect(line.status).toBe("FAIL");
    expect(line.detail).toContain('~/.claude/settings.json enabledPlugins["bstack@bstack"] = true');
    expect(line.detail).toContain('managed-settings.json enabledPlugins["BStack@market"] = "1.0"');
  });

  it("fails on a settings file that is not JSON", async () => {
    const line = await checkBstack([{ display: "~/.claude/settings.json", text: "{ not json" }]);
    expect(line).toMatchObject({ status: "FAIL", detail: expect.stringContaining("not valid JSON") });
  });

  it("reads the worker's --settings JSON, the managed, user and project files, and prints no absolute home path", async () => {
    const home = mkdtempSync(join(tmpdir(), "ic3-home-"));
    const repo = join(home, "repo");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "bstack@bstack": true } }));
    writeFileSync(join(repo, ".claude", "settings.local.json"), JSON.stringify({}));
    const sources = await realSettingsSources(repo, home)();
    expect(sources.map((s) => s.display)).toEqual([
      "claude-cli --settings (packages/workers/src/claude-cli.ts claudeSettings)",
      "/Library/Application Support/ClaudeCode/managed-settings.json",
      "~/.claude/settings.json",
      "~/.claude/settings.local.json",
      "<repo>/.claude/settings.json",
      "<repo>/.claude/settings.local.json",
    ]);
    expect(JSON.parse(sources[0]!.text!).enabledPlugins).toMatchObject({ "cc-plugin-telemetry@builtin": false });
    expect(sources[3]!.text).toBeNull();
    const line = await checkBstack(sources);
    expect(line.status).toBe("FAIL");
    expect(line.detail).toContain('~/.claude/settings.json enabledPlugins["bstack@bstack"] = true');
    expect(line.detail).not.toContain(home);
  });

  it("displayPath turns the home folder into ~", () => {
    expect(displayPath("/Users/owner/Movies/a.mov", "/Users/owner")).toBe("~/Movies/a.mov");
    expect(displayPath("/tmp/a.mov", "/Users/owner")).toBe("/tmp/a.mov");
  });
});

describe("keychain item presence (security find-generic-password without -w)", () => {
  /** A fake `security` binary: records its argv and exits with `code`. */
  function fakeSecurity(code: number) {
    const dir = mkdtempSync(join(tmpdir(), "ic3-security-"));
    const bin = join(dir, "security");
    const argvFile = join(dir, "argv");
    writeFileSync(bin, `#!/bin/sh\necho "$@" > '${argvFile}'\necho 'password: "should-not-be-read"'\nexit ${code}\n`);
    chmodSync(bin, 0o755);
    return { bin, argvFile };
  }

  it("passes when security exits 0, never with -w", async () => {
    const s = fakeSecurity(0);
    const line = await checkKeychain({ keychainItemExists: securityItemExists(s.bin) }, ITEM);
    expect(line.status).toBe("PASS");
    const argv = readFileSync(s.argvFile, "utf8").trim();
    expect(argv).toBe("find-generic-password -s youtube-agent-studio -a youtube-oauth");
    expect(argv).not.toContain("-w");
    expect(line.detail).not.toContain("should-not-be-read");
  });

  it("fails with a plain message when the item is missing (exit 44)", async () => {
    const line = await checkKeychain({ keychainItemExists: securityItemExists(fakeSecurity(44).bin) }, ITEM);
    expect(line).toMatchObject({ status: "FAIL", detail: expect.stringContaining("not found") });
  });

  it("fails on another security error", async () => {
    const line = await checkKeychain({ keychainItemExists: securityItemExists(fakeSecurity(51).bin) }, ITEM);
    expect(line).toMatchObject({ status: "FAIL", detail: expect.stringContaining("exited 51") });
  });
});

describe("token scopes: in-memory refresh, then tokeninfo; scope names only", () => {
  const deps = (g: ReturnType<typeof google>, secret = SECRET) => ({ readSecret: async () => secret, fetch: g.fetch });
  const printed = (lines: { detail: string }[]) => lines.map((l) => l.detail).join("\n");

  it("passes with force-ssl and analytics, uses the documented GET tokeninfo?access_token form and prints no secret", async () => {
    const g = google({ scope: `${FORCE_SSL} ${ANALYTICS} openid` });
    const lines = await checkScopes(deps(g), ITEM);
    expect(lines.map((l) => l.status)).toEqual(["PASS", "PASS"]);
    expect(lines[0]!.detail).toBe("youtube.force-ssl present; granted scopes: youtube.force-ssl yt-analytics.readonly openid");
    expect(g.calls.map((c) => [c.url, c.init?.method])).toEqual([
      ["https://oauth2.googleapis.com/token", "POST"],
      [`${TOKENINFO_URL}?access_token=access-abc`, "GET"],
    ]);
    expect(g.calls.every((c) => !c.url.includes("rtoken"))).toBe(true);
    expect(g.calls[1]!.init?.body).toBeUndefined();
    for (const secret of ["cid-123", "csecret-456", "rtoken-789", "access-abc"]) expect(printed(lines)).not.toContain(secret);
  });

  it("fails when yt-analytics.readonly is missing and says to re-consent with both scopes", async () => {
    const lines = await checkScopes(deps(google({ scope: FORCE_SSL })), ITEM);
    expect(lines.map((l) => l.status)).toEqual(["PASS", "FAIL"]);
    expect(lines[1]!.detail).toContain("yt-analytics.readonly missing");
    expect(lines[1]!.detail).toContain("Re-consent with both scopes (youtube.force-ssl and yt-analytics.readonly)");
  });

  it("never prints the tokeninfo URL (it carries the token) when the request throws", async () => {
    const lines = await checkScopes(deps(google({ scope: FORCE_SSL, tokeninfoThrows: true })), ITEM);
    expect(lines).toEqual([{ check: "scopes", status: "FAIL", detail: "tokeninfo request failed (TypeError)" }]);
    expect(printed(lines)).not.toContain("access-abc");
    expect(printed(lines)).not.toContain("tokeninfo?");
  });

  it("fails when youtube.force-ssl is missing", async () => {
    const lines = await checkScopes(deps(google({ scope: `${ANALYTICS} https://www.googleapis.com/auth/youtube.readonly` })), ITEM);
    expect(lines[0]).toMatchObject({ status: "FAIL", detail: "youtube.force-ssl missing; granted scopes: yt-analytics.readonly youtube.readonly" });
  });

  it("fails on a refused refresh (invalid_grant) without printing the credential", async () => {
    const lines = await checkScopes(deps(google({ tokenStatus: 400, tokenError: "invalid_grant" })), ITEM);
    expect(lines).toEqual([{ check: "scopes", status: "FAIL", detail: "OAuth refresh failed with HTTP 400 (invalid_grant)" }]);
  });

  it("fails on a secret that is not JSON or lacks a field, naming only the field", async () => {
    expect((await checkScopes(deps(google({ scope: FORCE_SSL }), "rtoken-789"), ITEM))[0]!.detail).toBe("keychain item service=youtube-agent-studio is not JSON");
    const lines = await checkScopes(deps(google({ scope: FORCE_SSL }), JSON.stringify({ client_id: "cid-123", refresh_token: "rtoken-789" })), ITEM);
    expect(lines[0]!.detail).toBe("keychain item service=youtube-agent-studio lacks client_secret");
  });

  it("fails when tokeninfo has no scope", async () => {
    expect((await checkScopes(deps(google({})), ITEM))[0]).toMatchObject({ status: "FAIL", detail: "tokeninfo answer has no scope" });
  });
});

describe("recording and the whole preflight", () => {
  it("prints the recording's sha256 and duration", () => {
    const file = recording(), digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    const line = checkRecording({ probeRecording }, file);
    expect(line.status).toBe("PASS");
    expect(line.detail).toBe(`video file ${displayPath(file)}: sha256 ${digest}, 60.0 s`);
    expect(checkRecording({ probeRecording }, file, "fixture.mp4").detail).toMatch(/^video file fixture\.mp4: sha256/);
  });

  it("fails on a missing recording", () => {
    expect(checkRecording({ probeRecording }, "/nonexistent/rec.cleanshotvideo")).toMatchObject({ status: "FAIL", detail: "recording rec.cleanshotvideo does not exist" });
  });

  it("the --fake stubs pass and every stubbed line says so", async () => {
    const lines = await runPreflight(stubPreflightDeps(), recording());
    expect(lines.map((l) => `${l.check} ${l.status}`)).toEqual(["bstack PASS", "keychain PASS", "scopes PASS", "scopes PASS", "tools PASS", "recording PASS"]);
    expect(lines.filter((l) => l.check !== "recording" && l.check !== "tools").every((l) => l.detail.startsWith("(stub) "))).toBe(true);
    expect(lines.find((l) => l.check === "tools")!.detail).toMatch(/^ffmpeg version .+; ffprobe version .+$/);
  });

  it("fails when ffmpeg or ffprobe cannot run", () => {
    const line = checkTools({ toolVersion: (t) => (t === "ffprobe" ? { ok: false, error: "ffprobe could not run: spawn ffprobe ENOENT" } : { ok: true, version: "ffmpeg version 9" }) });
    expect(line).toMatchObject({ check: "tools", status: "FAIL", detail: expect.stringContaining("ffprobe could not run") });
    expect(checkTools({ toolVersion: (t) => ({ ok: true, version: `${t} version 9` }) })).toMatchObject({ status: "PASS", detail: "ffmpeg version 9; ffprobe version 9" });
  });

  it("toolVersion reports a binary that cannot be spawned as could not run", () => {
    const before = process.env.PATH;
    process.env.PATH = mkdtempSync(join(tmpdir(), "ic3-nopath-"));
    try {
      expect(toolVersion("ffmpeg")).toMatchObject({ ok: false, error: expect.stringMatching(/^ffmpeg could not run/) });
    } finally {
      process.env.PATH = before;
    }
  });

  it("skips the scope check when the keychain item is missing", async () => {
    let read = 0;
    const deps: PreflightDeps = { ...stubPreflightDeps(), stub: false, keychainItemExists: async () => false, readSecret: async () => (read++, SECRET) };
    const lines = await runPreflight(deps, recording());
    expect(lines.find((l) => l.check === "scopes")).toMatchObject({ status: "FAIL", detail: "not checked: the keychain item is missing" });
    expect(read).toBe(0);
  });
});
