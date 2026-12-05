// Explicit, checkout-local installation only. Importing this module never installs or starts ant.
// Provenance: https://github.com/anthropics/anthropic-cli/releases/tag/v2.16.0
// Upstream tag commit: fd779dd90d3b3b0b20b9108de6c1377bb397bd13.
// ZIP hashes/lengths: GitHub release API and ant_2.16.0_checksums.txt (SHA-256
// f83d2f08d078bb0667672b9969cbd08e2af5c152ddea73990160d5f9862a2b0d).
// Inner hashes/lengths were measured from the single literal `ant` entry in each verified ZIP.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readSync, realpathSync, rmSync, unlinkSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ANT_VERSION = '2.16.0';
const releaseBase = 'https://github.com/anthropics/anthropic-cli/releases/download/v2.16.0/';
export const ANT_RELEASES = Object.freeze({
  arm64: Object.freeze({
    asset: 'ant_2.16.0_macos_arm64.zip', zipBytes: 14479110,
    zipSha256: '622e21aba6edff13e3d90a4007a418aa17ce4e85e33d0172b8cd5843bf130da6',
    binaryBytes: 50616586, binarySha256: '9df71cfdca1d821b3ea47e8a5449a7847b2334c441fd123231a5ce7de2f8cf79', cpu: 0x0100000c,
  }),
  x64: Object.freeze({
    asset: 'ant_2.16.0_macos_amd64.zip', zipBytes: 15598102,
    zipSha256: '4ab6d8c8a6b01d1278c71b7cbcabbe1ac6f3b8a368d6f378a575da130504b7ba',
    binaryBytes: 53547912, binarySha256: 'a96565ea67b4d1a7abd1e000a785a67110a4c6d6b94ce7cb360f6ea45b96d6f0', cpu: 0x01000007,
  }),
});

// Resolve the actual checked-in module, not cwd, an HTTP project, PATH, or any environment variable.
const script = realpathSync(fileURLToPath(import.meta.url));
const checkout = dirname(dirname(script));
const dirs = ['node_modules', '.cache', 'theia-account-tools', `ant-${ANT_VERSION}`, 'bin'];
export const ANT_LOCAL_PATH = join(checkout, ...dirs, 'ant');
const fail = (reason) => { throw new Error(reason); };
const absent = (err) => err?.code === 'ENOENT';
const owned = (st) => st.uid === process.getuid();
const envFor = (home) => ({ HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
  XDG_DATA_HOME: home, XDG_STATE_HOME: home, PATH: '/usr/bin:/bin', LC_ALL: 'C' });

function selectRelease(platform, arch) {
  if (platform !== 'darwin' || !Object.hasOwn(ANT_RELEASES, arch)) fail('Only macOS arm64 and x64 are supported.');
  return ANT_RELEASES[arch];
}
function assertDir(path, isPrivate) {
  const st = lstatSync(path);
  if (!st.isDirectory() || !owned(st) || (st.mode & (isPrivate ? 0o077 : 0o022))) {
    fail('Refusing an unsafe cache directory (symlink, ownership or permissions).');
  }
}
function ensureDirs(create) {
  let path = checkout;
  assertDir(path, false);
  for (const [index, name] of dirs.entries()) {
    path = join(path, name);
    if (create) {
      try { mkdirSync(path, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    // A pre-existing node_modules/.cache may serve other packages. Never change its permissions.
    assertDir(path, index >= 2);
  }
}

// Never follow files or block on FIFOs. Check a single open inode and confirm it still names the path.
function verifyFile(path, bytes, sha256, cpu) {
  const st = lstatSync(path);
  if (!st.isFile() || !owned(st) || st.nlink !== 1 || (st.mode & 0o022) || st.size !== bytes) {
    fail('Refusing a file with unexpected type, size, links, ownership or permissions.');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (before.dev !== st.dev || before.ino !== st.ino) fail('File changed before verification.');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(128 * 1024);
    let total = 0;
    for (let count; (count = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      if (total === 0 && cpu !== undefined && (count < 16 || chunk.readUInt32LE(0) !== 0xfeedfacf ||
          chunk.readUInt32LE(4) !== cpu || chunk.readUInt32LE(12) !== 2)) fail('Unexpected Mach-O architecture or executable type.');
      if ((total += count) > bytes) fail('File size changed during verification.');
      hash.update(chunk.subarray(0, count));
    }
    const end = lstatSync(path);
    if (end.dev !== st.dev || end.ino !== st.ino || end.ctimeMs !== st.ctimeMs ||
        total !== bytes || hash.digest('hex') !== sha256) fail('Pinned SHA-256 verification failed.');
  } finally { closeSync(fd); }
}
function verifyBinary(path, release) {
  verifyFile(path, release.binaryBytes, release.binarySha256, release.cpu);
  if (!(lstatSync(path).mode & 0o100)) fail('Existing verified file is not owner-executable; refusing to alter it.');
}
function runSystem(cmd, args, home, opts = {}) {
  const result = spawnSync(cmd, args, { cwd: home, env: envFor(home), stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024, ...opts });
  if (result.error || result.status !== 0) fail(`System tool failed: ${cmd.split('/').pop()}.`);
  return result.stdout ?? '';
}
function extractCandidate(zip, dest, release, stage) {
  // No archive-controlled path is ever written. Authenticate the *entire* archive before invoking unzip.
  verifyFile(zip, release.zipBytes, release.zipSha256);
  const names = runSystem('/usr/bin/unzip', ['-Z1', zip], stage).split(/\r?\n/);
  if (names.filter((name) => name === 'ant').length !== 1) fail('ZIP must have exactly one literal ant entry.');
  const fd = openSync(dest, 'wx', 0o600);
  try { runSystem('/usr/bin/unzip', ['-p', zip, 'ant'], stage, { stdio: ['ignore', fd, 'ignore'] }); }
  finally { closeSync(fd); }
  verifyFile(dest, release.binaryBytes, release.binarySha256, release.cpu);
}
function publishNoReplace(candidate, dest, release) {
  verifyFile(candidate, release.binaryBytes, release.binarySha256, release.cpu);
  chmodSync(candidate, 0o500);
  try { linkSync(candidate, dest); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    verifyBinary(dest, release); // Concurrent installer may have won. Never replace its file.
    return false;
  }
  unlinkSync(candidate); // The final binary now has exactly one link.
  verifyBinary(dest, release);
  return true;
}
function setup(release, checkOnly) {
  ensureDirs(!checkOnly);
  // Only absence of the directory entry permits a download. Any other fault is terminal.
  let present = true;
  try { lstatSync(ANT_LOCAL_PATH); } catch (err) { if (!absent(err)) throw err; present = false; }
  if (present) { verifyBinary(ANT_LOCAL_PATH, release); return false; }
  if (checkOnly) fail('No checkout-local ant has been installed.');
  const stage = mkdtempSync(join(dirname(ANT_LOCAL_PATH), '.setup-'));
  try {
    const zip = join(stage, 'release.zip');
    runSystem('/usr/bin/curl', ['-q', '--fail', '--silent', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--max-redirs', '5', '--max-time', '120',
      '--max-filesize', String(release.zipBytes), '--output', zip, releaseBase + release.asset], stage, { timeout: 125_000 });
    const candidate = join(stage, 'candidate');
    extractCandidate(zip, candidate, release, stage);
    ensureDirs(false);
    return publishNoReplace(candidate, ANT_LOCAL_PATH, release);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

// The version probe has no inherited environment, network, Mach service lookups (including Keychain),
// user-home reads, or subprocesses. Permit dyld/system initialization, but not writes outside its
// empty temporary home. An unavailable sandbox is an error, never an unsandboxed fallback.
const versionProfile = `(version 1)
(allow default)
(deny network*)
(deny mach-lookup)
(deny file-read* file-write* (subpath "/Users") (subpath (param "REAL_HOME"))
  (subpath "/private/var/folders") (subpath "/Library/Keychains") (subpath "/System/Library/Keychains"))
(allow file-read* (literal (param "ANT")) (subpath (param "PROBE_HOME")))
(deny file-write*)
(allow file-write* (subpath (param "PROBE_HOME")) (literal "/dev/null"))
(deny process-exec)
(allow process-exec (literal (param "ANT")))
(deny process-fork)`;
function offlineVersion(release) {
  ensureDirs(false);
  verifyBinary(ANT_LOCAL_PATH, release);
  const home = mkdtempSync(join(realpathSync('/tmp'), 'theia-ant-version-'));
  try {
    const raw = runSystem('/usr/bin/sandbox-exec', ['-p', versionProfile, '-D', `ANT=${ANT_LOCAL_PATH}`,
      '-D', `REAL_HOME=${userInfo().homedir}`, '-D', `PROBE_HOME=${home}`, ANT_LOCAL_PATH, '--version'], home, { timeout: 15_000 }).trim();
    if (raw !== `ant version ${ANT_VERSION}`) {
      fail('Unexpected offline ant --version output.');
    }
    return raw;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === script; } catch { return false; } })()) {
  try {
    const args = process.argv.slice(2);
    if (args.length && !(args.length === 1 && args[0] === '--check')) fail('Usage: node scripts/setup-claude-account.mjs [--check]');
    const release = selectRelease(process.platform, process.arch);
    const installed = setup(release, args.length === 1);
    const version = offlineVersion(release);
    console.log(`${installed ? 'Installed' : 'Verified existing'} checkout-local ant (${process.arch}): ${ANT_LOCAL_PATH}`);
    console.log(`SHA-256: ${release.binarySha256}\nOffline --version: ${version}`);
  } catch (err) {
    // No stderr from subprocesses is forwarded. System errors can only mention the fixed checkout/scratch.
    console.error(`Setup failed: ${err?.message ?? 'unknown error'}`); process.exitCode = 1;
  }
}
