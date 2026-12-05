import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

export type ClaudeConsoleAccountFailure = 'not_installed' | 'unsupported' | 'different_auth' | 'provider_setup' | 'failed' | 'timed_out' | 'cancelled';
type Check = 'signed_in' | 'signed_out' | ClaudeConsoleAccountFailure;
export interface ClaudeConsoleAccount {
  login(signal: AbortSignal): Promise<undefined | ClaudeConsoleAccountFailure>;
  /** Local credential selection only. Does not refresh a token or verify API access. */
  check(signal: AbortSignal): Promise<Check>;
  /** Display label from the last successful check (email and organization name). */
  describe(signal: AbortSignal): Promise<{ email?: string; org?: string } | null>;
  /** Sign out of Theia's private Claude Console profile only. */
  logout(signal: AbortSignal): Promise<undefined | ClaudeConsoleAccountFailure>;
}
export interface ClaudeConsoleAccountOptions {
  /** Trusted server configuration only: a directory below the private Theia Studio/auth root. */
  configDir?: string;
  /** Hermetic unit tests only. Never populate any of these from requests, the workspace or env. */
  testing?: { home: string; checkout: string; brewPrefixes: readonly string[]; sha256: string;
    platform?: NodeJS.Platform; arch?: string; versionMs?: number; checkMs?: number; loginMs?: number; graceMs?: number };
}

// Hashes of the Mach-O `ant` member of the SHA256-verified official v2.16.0 release ZIPs.
// https://github.com/anthropics/homebrew-tap/blob/main/Casks/ant.rb
// https://github.com/anthropics/anthropic-cli/releases/tag/v2.16.0
const VERSION = '2.16.0';
const DIGEST = { arm64: '9df71cfdca1d821b3ea47e8a5449a7847b2334c441fd123231a5ce7de2f8cf79',
  x64: 'a96565ea67b4d1a7abd1e000a785a67110a4c6d6b94ce7cb360f6ea45b96d6f0' };
const CHECKOUT = fileURLToPath(new URL('../../../../', import.meta.url));
const MAX_EXE = 64 * 1024 * 1024;
const noEntry = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** No PATH lookup, executable override, brew invocation, npm shim or checkout-relative-to-cwd lookup. */
async function findBinary(checkout: string, prefixes: readonly string[]): Promise<{ file: string } | 'not_installed' | 'unsupported'> {
  const local = join(checkout, 'node_modules/.cache/theia-account-tools', `ant-${VERSION}`, 'bin/ant');
  const candidates = [[local, local], ...prefixes.map(p => [join(p, 'bin/ant'), join(p, 'Caskroom/ant', VERSION, 'ant')])] as [string, string][];
  for (const [entry, expected] of candidates) {
    try { await lstat(entry); } catch (e) { if (noEntry(e)) continue; return 'unsupported'; }
    if (!isAbsolute(expected) || await realpath(entry).catch(() => '') !== expected) return 'unsupported';
    return { file: expected }; // A mismatched/tampered candidate is not grounds to try another binary.
  }
  return 'not_installed';
}

async function matchesRelease(file: string, digest: string, uid: number, signal: AbortSignal): Promise<boolean> {
  // Check type before open; O_NONBLOCK/O_NOFOLLOW also close FIFO/leaf-symlink races.
  const ownerAndMode = (s: { uid: number; mode: number }) => (s.uid === 0 || s.uid === uid) && (s.mode & 0o022) === 0;
  const parent = await lstat(dirname(file));
  if (!parent.isDirectory() || !ownerAndMode(parent) || !(await lstat(file)).isFile() || await realpath(file) !== file) return false;
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const s = await handle.stat();
    if (!s.isFile() || !ownerAndMode(s) || !(s.mode & 0o111) || s.size <= 0 || s.size > MAX_EXE) return false;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(s.size, 256 * 1024));
    for (let pos = 0; pos < s.size;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, s.size - pos), pos);
      if (bytesRead === 0) return false;
      hash.update(buffer.subarray(0, bytesRead)); pos += bytesRead;
    }
    const now = await lstat(file);
    return s.dev === now.dev && s.ino === now.ino && s.size === now.size && s.ctimeMs === now.ctimeMs && hash.digest('hex') === digest;
  } finally { await handle.close(); }
}

async function privateProfile(home: string, dir: string, uid: number): Promise<boolean> {
  const auth = join(home, 'Library/Application Support/Theia Studio/auth');
  if (!isAbsolute(home) || await realpath(home) !== home || !dir.startsWith(auth + sep) || resolve(dir) !== dir || /[\x00-\x1f\x7f]/.test(dir)) return false;
  // Walk, never recursively follow an existing symlink or chmod someone else's directory.
  // Existing Library/Application Support can be readable, but private auth directories must be 0700.
  let p = home;
  for (const part of ['', ...relative(home, dir).split(sep)]) {
    if (part) {
      p = join(p, part);
      try { await mkdir(p, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    const s = await lstat(p);
    if (!s.isDirectory() || s.uid !== uid || (s.mode & 0o022) || ((p === auth || p.startsWith(auth + sep)) && (s.mode & 0o777) !== 0o700)) return false;
  }
  return true;
}

type LineReader = { limit: number; line: (text: string) => void };
type ProcessResult = 'ok' | 'failed' | 'timed_out' | 'cancelled';
function run(file: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal,
  ms: number, grace: number, reader?: LineReader): Promise<ProcessResult> {
  if (signal.aborted) return Promise.resolve('cancelled');
  return new Promise(resolveResult => {
    // The upstream login prints its fallback URL/code prompt. Both streams go straight to /dev/null.
    const child = spawn(file, args, { shell: false, detached: true, cwd, env, stdio: ['ignore', reader ? 'pipe' : 'ignore', 'ignore'] });
    let settled = false, closed = false, failure: ProcessResult | undefined, hard: NodeJS.Timeout | undefined;
    let partial = '', bytes = 0;
    const send = (sig: NodeJS.Signals) => {
      if (child.pid !== undefined) try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* already gone */ } }
    };
    const finish = (r: ProcessResult) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(hard); signal.removeEventListener('abort', abort); partial = ''; resolveResult(r);
    };
    const stop = (reason: ProcessResult) => {
      if (failure || settled) return;
      failure = reason; partial = ''; send('SIGTERM');
      // Even when the parent exits early, a descendant in its group may have ignored TERM.
      hard = setTimeout(() => {
        send('SIGKILL'); child.stdout?.destroy();
        if (closed) finish(reason);
        else hard = setTimeout(() => finish(reason), grace);
      }, grace);
    };
    const abort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timed_out'), ms);
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => { if (!child.pid) finish(failure ?? 'failed'); else stop('failed'); });
    child.stdout?.on('error', () => stop('failed'));
    if (reader) child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (failure || settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > reader.limit) return stop('failed');
      partial += chunk;
      let n: number;
      while ((n = partial.indexOf('\n')) >= 0) {
        if (n > 4096) return stop('failed');
        reader.line(stripVTControlCharacters(partial.slice(0, n)).replace(/\r$/, '')); partial = partial.slice(n + 1);
      }
      if (partial.length > 4096) stop('failed');
    });
    child.once('close', code => {
      closed = true;
      if (failure) return; // Keep the scheduled process-group KILL even after an early close.
      if (reader && partial) reader.line(stripVTControlCharacters(partial).replace(/\r$/, ''));
      finish(code === 0 ? 'ok' : 'failed');
    });
    if (signal.aborted) abort();
  });
}

// v2.16.0 pkg/cmd/cmd_auth.go: authStatus/writeRow. Never retain or return status values,
// masked credential prefixes, user/organization names, paths, expiry details, or raw diagnostics.
function statusReader(dir: string) {
  let section: 'before' | 'credentials' | 'after' = 'before', bad = false, correctDir = false;
  let outcome: Check | undefined, who: { email?: string; org?: string } | undefined;
  const set = (value: Check) => { if (outcome) bad = true; else outcome = value; };
  const line = (s: string) => {
    if (s === 'Credentials') { if (section !== 'before') bad = true; section = 'credentials'; return; }
    if (section === 'before' && s.startsWith('Config dir:')) {
      if (correctDir || s.slice('Config dir:'.length).trimStart() !== dir) bad = true; else correctDir = true;
      return;
    }
    if (section !== 'credentials') return;
    if (s === 'Base URL') { section = 'after'; return; }
    if (s.startsWith('  (active) * ')) {
      const label = s.slice('  (active) * '.length);
      if (/^Profile \(user_oauth\) \[via (?:active_config|--profile\/ANTHROPIC_PROFILE)\][ \t]+\S/.test(label)) set('signed_in');
      else if (/^(?:Profile \((?!user_oauth\))[^()]+\)|ANTHROPIC_(?:API_KEY|AUTH_TOKEN)\b|--(?:api-key|auth-token)-stdin\b|Federation \(jwt-bearer\)|Google Cloud\b|AWS\b|Foundry\b|Bedrock\b)/.test(label)) set('different_auth');
      else bad = true;
    } else if (s === '  (profile "default" not configured \u2014 run `ant auth login` to set it up)' ||
        s === '  (profile "default" configured but not logged in \u2014 run `ant auth login`)' ||
        s === '  (no credential configured \u2014 set ANTHROPIC_API_KEY or run `ant auth login`)') set('signed_out');
    else if (s.startsWith('  (profile config unreadable:') || s.startsWith('  (credentials unreadable:')) set('provider_setup');
    // The pinned CLI also prints an optional headline, inactive rows, and indented details.
    // Never let a second, unknown credential declaration coexist with a successful marker.
    else if (s.startsWith('  Logged in ')) {
      // "  Logged in to <org> as <email>" | "as <email>" | "to <org>" (loggedInSummary in the pinned CLI).
      const m = /^  Logged in (?:to (.{1,80}?)(?: as (\S{3,255}))?|as (\S{3,255}))$/.exec(s);
      const email = m?.[2] ?? m?.[3];
      if (m) who = { ...(m[1] ? { org: m[1] } : {}), ...(email ? { email } : {}) };
    }
    else if (s && !/^(?:  Logged in \S|           \* \S|               (?:expires|scope|organization|client_id|federation_rule_id|service_account_id|project|location|workspace_id|region|resource):[ \t]+)/.test(s)) bad = true;
  };
  return { line, limit: 32 * 1024, result: (): Check => correctDir && section === 'after' && !bad && outcome ? outcome : 'failed', who: () => who };
}

export function createClaudeConsoleAccount(options: ClaudeConsoleAccountOptions = {}): ClaudeConsoleAccount {
  const t = options.testing;
  let lastWho: { email?: string; org?: string } | undefined;
  async function operate(action: 'login' | 'status' | 'logout', external: AbortSignal): Promise<Check | undefined> {
    if (external.aborted) return 'cancelled';
    const arch = t?.arch ?? process.arch;
    if ((t?.platform ?? process.platform) !== 'darwin' || (arch !== 'arm64' && arch !== 'x64')) return 'unsupported';
    const ms = action === 'login' ? (t?.loginMs ?? 180_000) : action === 'logout' ? 15_000 : (t?.checkMs ?? 8_000);
    const deadline = AbortSignal.timeout(ms), signal = AbortSignal.any([external, deadline]);
    const stopped = () => external.aborted ? 'cancelled' : deadline.aborted ? 'timed_out' : undefined;
    try {
      const candidate = await findBinary(t?.checkout ?? CHECKOUT, t?.brewPrefixes ?? ['/opt/homebrew', '/usr/local']);
      if (typeof candidate === 'string') return stopped() ?? candidate;
      const uid = process.getuid!(), file = candidate.file, digest = t?.sha256 ?? DIGEST[arch];
      const verified = () => matchesRelease(file, digest, uid, signal).catch(() => false);
      if (!await verified()) return stopped() ?? 'unsupported';
      const home = t?.home ?? userInfo().homedir;
      const dir = options.configDir ?? join(home, 'Library/Application Support/Theia Studio/auth/anthropic-console');
      if (!await privateProfile(home, dir, uid).catch(() => false)) return stopped() ?? 'provider_setup';
      const env = { HOME: home, PATH: '/usr/bin:/bin', LC_ALL: 'C', TERM: 'dumb', NO_COLOR: '1', ANTHROPIC_CONFIG_DIR: dir, ANTHROPIC_PROFILE: 'default' };
      const grace = t?.graceMs ?? 250;
      let lines = 0, versionOK = false;
      const version = await run(file, ['--version'], env, dir, signal, t?.versionMs ?? 3_000, grace, {
        limit: 256, line: value => { lines++; versionOK = value === `ant version ${VERSION}`; },
      });
      if (version !== 'ok') return stopped() ?? (version === 'failed' ? 'unsupported' : version);
      if (lines !== 1 || !versionOK || !await verified()) return stopped() ?? 'unsupported';
      const status = action === 'status' ? statusReader(dir) : undefined;
      const out = await run(file, ['auth', action], env, dir, signal, ms, grace, status);
      const result = stopped() ?? (out === 'ok' ? status?.result() : out);
      if (action === 'status') lastWho = result === 'signed_in' ? status?.who() : undefined;
      return result;
    } catch { return stopped() ?? 'failed'; } // Never surface a child error or its output.
  }
  return {
    login: async signal => { const r = await operate('login', signal); return r === 'signed_in' || r === 'signed_out' ? 'failed' : r; },
    check: async signal => (await operate('status', signal)) ?? 'failed',
    /** The account the last successful status check reported; parsed from the pinned CLI, display only. */
    describe: async () => lastWho ?? null,
    /** Signs out only Theia's private profile (its own config dir); the official CLI revokes that profile's tokens. */
    logout: async signal => { const r = await operate('logout', signal); if (r === undefined) lastWho = undefined; return r === 'signed_in' || r === 'signed_out' ? 'failed' : r; },
  };
}
