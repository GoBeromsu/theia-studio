#!/usr/bin/env node
// Writes a clean copy of the committed tree for publishing: no Git history and none of the fixtures cut from the
// owner's own recordings. It refuses to finish if a personal path, an email address or a secret-looking string is left.
//   node scripts/export-public.mjs <empty output folder> [--ref HEAD]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const [out, ...rest] = process.argv.slice(2);
const ref = rest.includes('--ref') ? rest[rest.indexOf('--ref') + 1] : 'HEAD';
if (!out) { process.stderr.write('usage: node scripts/export-public.mjs <empty output folder> [--ref HEAD]\n'); process.exit(2); }
if (existsSync(out) && readdirSync(out).length) { process.stderr.write(`${out} is not empty\n`); process.exit(2); }
mkdirSync(out, { recursive: true });

// Recordings of the owner and everything derived from them, internal planning notes, and local-only config.
const REMOVE = ['contracts/fixtures/recording', 'contracts/fixtures/roles', 'docs/briefs', 'docs/spikes', 'docs/design-system/project', 'sites/theia/.vercel', '.agents'];
const archive = spawnSync('git', ['archive', '--format=tar', ref], { maxBuffer: 1 << 30 });
if (archive.status !== 0) { process.stderr.write(archive.stderr.toString()); process.exit(1); }
execFileSync('tar', ['-x', '-C', out], { input: archive.stdout });
for (const path of REMOVE) rmSync(join(out, path), { recursive: true, force: true });

// Placeholder names used by tests (/Users/owner/..., gildong@gmail.com) are fine; anything else is treated as real.
const PLACEHOLDER_USERS = new Set(['owner', 'me', 'someone', 'private', 'you', 'user', 'name', 'example', 'test']);
const PLACEHOLDER_MAIL = new Set(['gildong', 'user', 'someone', 'example', 'test', 'owner']);
/** A deliberately fake key that the leak-detection tests must see. */
const FAKE_SECRET_FILES = new Set(['cards/metadata/fixtures/work-metadata-api-key.json']);
function leaks(text, rel) {
  const found = [];
  for (const m of text.matchAll(/\/Users\/([A-Za-z][A-Za-z0-9_-]*)\//g)) if (!PLACEHOLDER_USERS.has(m[1].toLowerCase())) found.push(`home folder of "${m[1]}"`);
  for (const m of text.matchAll(/([A-Za-z0-9._%+-]+)@(gmail|naver|kakao|icloud)\.[a-z.]+/gi)) if (!PLACEHOLDER_MAIL.has(m[1].replace(/^.*-/, '').toLowerCase())) found.push('email address');
  if (!FAKE_SECRET_FILES.has(rel) && /(sk-(proj|ant)-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/.test(text)) found.push('secret-looking token');
  return [...new Set(found)];
}
const TEXT = /\.(ts|tsx|mjs|js|json|md|css|html|py|yaml|yml|toml|sh|svg|txt)$/;
const findings = [], media = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name), s = statSync(file);
    if (s.isDirectory()) { walk(file); continue; }
    const rel = relative(out, file);
    if (/\.(mp4|mov|mkv|wav|png|jpe?g|webp)$/i.test(name)) media.push({ file: rel, bytes: s.size });
    if (!TEXT.test(name) || s.size > 2_000_000) continue;
    for (const kind of leaks(readFileSync(file, 'utf8'), rel)) findings.push({ file: rel, kind });
  }
})(out);
const report = { ref: execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim(), removed: REMOVE, media_kept: media.length, findings };
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (findings.length) { process.stderr.write('Personal or secret-looking text is still in the export; fix the files above before publishing.\n'); process.exit(1); }
