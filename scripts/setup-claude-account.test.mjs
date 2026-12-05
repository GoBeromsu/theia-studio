// All artifacts, Mach-O headers and ZIPs below are synthetic. No test starts ant or makes network calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { ANT_LOCAL_PATH, ANT_RELEASES, ANT_VERSION } from './setup-claude-account.mjs';

const script = fileURLToPath(new URL('./setup-claude-account.mjs', import.meta.url));
// Only the disposable fixture exposes private file primitives. The shipped module exports immutable
// manifest values, not functions that callers could direct at a custom URL, install path or hash.
const bridgeDir = mkdtempSync(join(tmpdir(), 'theia-ant-fixture-'));
after(() => rmSync(bridgeDir, { recursive: true, force: true }));
const bridge = join(bridgeDir, 'fixture.mjs');
writeFileSync(bridge, readFileSync(script, 'utf8') + '\nexport {selectRelease, assertDir, verifyFile, extractCandidate, publishNoReplace};\n', { mode: 0o600 });
const h = await import(pathToFileURL(bridge).href);
const suffix = 'node_modules/.cache/theia-account-tools/ant-2.16.0/bin/ant';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const fake = Buffer.alloc(32);
fake.writeUInt32LE(0xfeedfacf, 0); fake.writeUInt32LE(0x0100000c, 4); fake.writeUInt32LE(2, 12);
const pin = { binaryBytes: fake.length, binarySha256: sha(fake), cpu: 0x0100000c };
const fixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'theia-ant-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (name, data) => writeFileSync(name, data, { mode: 0o600, flag: 'wx' });

// ZIP_STORED fixtures, generated in memory. Includes duplicate names and traversal/near-match decoys
// without executing any archiver or ever unpacking untrusted paths to the filesystem.
function zip(entries) {
  const locals = [], central = []; let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name), data = Buffer.from(content), sum = crc32(data);
    const entry = Buffer.alloc(30); entry.writeUInt32LE(0x04034b50, 0); entry.writeUInt16LE(20, 4);
    entry.writeUInt32LE(sum, 14); entry.writeUInt32LE(data.length, 18); entry.writeUInt32LE(data.length, 22);
    entry.writeUInt16LE(filename.length, 26);
    const index = Buffer.alloc(46); index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(20, 4); index.writeUInt16LE(20, 6); index.writeUInt32LE(sum, 16);
    index.writeUInt32LE(data.length, 20); index.writeUInt32LE(data.length, 24);
    index.writeUInt16LE(filename.length, 28); index.writeUInt32LE(offset, 42);
    locals.push(entry, filename, data); central.push(index, filename); offset += entry.length + filename.length + data.length;
  }
  const catalog = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(catalog.length, 12);
  end.writeUInt32LE(offset, 16); return Buffer.concat([...locals, catalog, end]);
}
function writeZip(file, entries) {
  const data = zip(entries); put(file, data); return { ...pin, zipBytes: data.length, zipSha256: sha(data) };
}

test('the fixed module-relative path and both architecture pins are immutable', () => {
  assert.equal(ANT_VERSION, '2.16.0'); assert.equal(ANT_LOCAL_PATH, join(dirname(dirname(realpathSync(script))), suffix));
  assert.equal(ANT_RELEASES.arm64.binarySha256, '9df71cfdca1d821b3ea47e8a5449a7847b2334c441fd123231a5ce7de2f8cf79');
  assert.equal(ANT_RELEASES.x64.binarySha256, 'a96565ea67b4d1a7abd1e000a785a67110a4c6d6b94ce7cb360f6ea45b96d6f0');
  for (const [arch, release] of Object.entries(ANT_RELEASES)) { assert.ok(Object.isFrozen(release));
    assert.deepEqual(h.selectRelease('darwin', arch), release); assert.match(release.zipSha256, /^[0-9a-f]{64}$/); }
  assert.ok(Object.isFrozen(ANT_RELEASES)); assert.throws(() => h.selectRelease('linux', 'arm64'));
  assert.throws(() => h.selectRelease('darwin', 'ia32')); assert.throws(() => h.selectRelease('darwin', '__proto__'));
});

test('an authentic fixture archive writes only the literal root ant entry, not nearby or traversal entries', (t) => {
  const root = fixture(t), stage = join(root, 'stage'); mkdirSync(stage, { mode: 0o700 });
  const archive = join(stage, 'zip'), dest = join(stage, 'candidate');
  const spec = writeZip(archive, [['../escaped', 'no'], ['nested/ant', 'no'], ['ant.old', 'no'], ['ant', fake]]);
  h.extractCandidate(archive, dest, spec, stage); assert.deepEqual(readFileSync(dest), fake);
  assert.deepEqual(readdirSync(stage).sort(), ['candidate', 'zip']); assert.ok(!existsSync(join(root, 'escaped')));
  assert.equal(lstatSync(dest).mode & 0o777, 0o600);
});

test('bad outer digest fails before extraction; missing/duplicate exact entry and wrong inner digest fail closed', (t) => {
  const root = fixture(t); const a = join(root, 'a'), b = join(root, 'b'), c = join(root, 'c'), dest = join(root, 'out');
  const ap = writeZip(a, [['ant', fake]]), bp = writeZip(b, [['nested/ant', fake]]), cp = writeZip(c, [['ant', fake], ['ant', fake]]);
  assert.throws(() => h.extractCandidate(a, dest, { ...ap, zipSha256: '0'.repeat(64) }, root), /SHA-256/);
  assert.ok(!existsSync(dest)); assert.throws(() => h.extractCandidate(b, dest, bp, root), /exactly one/);
  assert.throws(() => h.extractCandidate(c, dest, cp, root), /exactly one/); assert.ok(!existsSync(dest));
  assert.throws(() => h.extractCandidate(a, dest, { ...ap, binarySha256: '0'.repeat(64) }, root), /SHA-256/);
  assert.equal(lstatSync(dest).mode & 0o111, 0); // A rejected staging file is never executable and never published.
});

test('architecture, symlinks, hard links, oversized files, and unsafe directory permissions are rejected', (t) => {
  const root = fixture(t), bin = join(root, 'bin'), sym = join(root, 'symbolic'), hard = join(root, 'hard');
  put(bin, fake); assert.throws(() => h.verifyFile(bin, fake.length, pin.binarySha256, 7), /architecture/);
  assert.throws(() => h.verifyFile(bin, 1, pin.binarySha256), /unexpected/);
  symlinkSync(bin, sym); assert.throws(() => h.verifyFile(sym, fake.length, pin.binarySha256));
  linkSync(bin, hard); assert.throws(() => h.verifyFile(bin, fake.length, pin.binarySha256));
  const dir = join(root, 'shared'), link = join(root, 'dir-link'); mkdirSync(dir, { mode: 0o700 });
  h.assertDir(dir, true); chmodSync(dir, 0o755); assert.throws(() => h.assertDir(dir, true), /unsafe/);
  chmodSync(dir, 0o777); assert.throws(() => h.assertDir(dir, false), /unsafe/);
  symlinkSync(root, link); assert.throws(() => h.assertDir(link, true), /unsafe/);
});

test('atomic install never replaces a different destination, and an identical preexisting binary is untouched', (t) => {
  const root = fixture(t), candidate = join(root, 'candidate'), dest = join(root, 'ant'); put(candidate, fake);
  assert.equal(h.publishNoReplace(candidate, dest, pin), true); assert.ok(!existsSync(candidate));
  const first = lstatSync(dest); assert.equal(first.mode & 0o777, 0o500); assert.equal(first.nlink, 1);
  put(candidate, fake); assert.equal(h.publishNoReplace(candidate, dest, pin), false);
  const next = lstatSync(dest); assert.equal(next.ino, first.ino); assert.equal(next.ctimeMs, first.ctimeMs);
  const competing = join(root, 'already-there'); put(competing, Buffer.alloc(fake.length, 1));
  assert.throws(() => h.publishNoReplace(candidate, competing, pin)); assert.deepEqual(readFileSync(competing), Buffer.alloc(fake.length, 1));
  const link = join(root, 'bad-link'); symlinkSync(competing, link); assert.throws(() => h.publishNoReplace(candidate, link, pin));
  assert.ok(lstatSync(link).isSymbolicLink());
});

test('CLI anchors to the script; a mismatched file, symlinked tree, or override argument never triggers setup', (t) => {
  const root = fixture(t), checkout = join(root, 'checkout'), other = join(root, 'other-cwd');
  const scripts = join(checkout, 'scripts'); mkdirSync(scripts, { recursive: true, mode: 0o700 }); mkdirSync(other, { mode: 0o700 });
  const tool = join(scripts, 'setup-claude-account.mjs'); copyFileSync(script, tool);
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], { cwd: other, encoding: 'utf8', timeout: 5000,
    env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, THEIA_PROJECT_ROOT: other } });
  let r = run('--dest', other); assert.equal(r.status, 1); assert.match(r.stderr, /Usage:/); assert.ok(!existsSync(join(checkout, 'node_modules')));
  if (process.platform !== 'darwin' || !Object.hasOwn(ANT_RELEASES, process.arch)) return;
  const target = join(checkout, suffix); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  r = run('--check'); assert.equal(r.status, 1); assert.match(r.stderr, /No checkout-local/);
  put(target, 'pre-existing content'); const before = lstatSync(target); r = run(); assert.equal(r.status, 1);
  assert.match(r.stderr, /unexpected/); assert.equal(readFileSync(target, 'utf8'), 'pre-existing content');
  assert.equal(lstatSync(target).ctimeMs, before.ctimeMs); assert.deepEqual(readdirSync(dirname(target)), ['ant']);
  const modules = join(checkout, 'node_modules'); rmSync(modules, { recursive: true }); symlinkSync(other, modules);
  r = run(); assert.equal(r.status, 1); assert.match(r.stderr, /unsafe cache directory/); assert.deepEqual(readdirSync(other), []);
});
