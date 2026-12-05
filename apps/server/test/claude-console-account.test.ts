import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClaudeConsoleAccount, type ClaudeConsoleAccountOptions } from '../src/editor/claude-console-account.ts';

const execute = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const active = '  (active) * Profile (user_oauth) [via --profile/ANTHROPIC_PROFILE]       TEST-MASKED...';
const out = '  (profile "default" not configured \u2014 run `ant auth login` to set it up)';
const fresh = () => new AbortController().signal;
function output(row: string, complete = true) {
  return `process.stdout.write('Active profile:  default (from --profile / ANTHROPIC_PROFILE)\\nConfig dir:      ' + env.ANTHROPIC_CONFIG_DIR + '\\n\\nCredentials\\n' + ${JSON.stringify(row)} + ${JSON.stringify(complete ? '\n\nBase URL\n  (active) * SDK default                                    https://api.anthropic.com\n\nWorkspace\n  (active) * Workspace                                      synthetic\n' : '\n')});`;
}
async function fixture(auth = output(active), version = `console.log('ant version 2.16.0');`) {
  // Only fixture-controlled paths. No child or driver in this suite ever consults the real ant, home or network.
  const home = await realpath(await mkdtemp(join(tmpdir(), 'theia-account-fixture-'))); roots.push(home);
  const checkout = join(home, 'checkout'), prefix = join(home, 'brew'), work = join(home, 'a-project');
  const local = join(checkout, 'node_modules/.cache/theia-account-tools/ant-2.16.0/bin/ant');
  const dir = join(home, 'Library/Application Support/Theia Studio/auth/anthropic-console');
  const marker = join(home, 'invocations');
  await mkdir(dirname(local), { recursive: true, mode: 0o700 }); await mkdir(work);
  const script = `#!${process.execPath}\nconst fs = require('node:fs'), env = process.env;\nconst args = process.argv.slice(2);\nconst devnull = fd => fs.fstatSync(fd).isCharacterDevice() && fs.fstatSync(fd).rdev === fs.statSync('/dev/null').rdev;\nfs.appendFileSync(${JSON.stringify(marker)},JSON.stringify({args, cwd:process.cwd(),home:env.HOME,dir:env.ANTHROPIC_CONFIG_DIR,path:env.PATH,keys:Object.keys(env).sort(),devnull:[0,1,2].map(devnull)})+'\\n');\nif(args.join(' ')==='--version'){${version}}else if(args.join(' ')==='auth status'||args.join(' ')==='auth login'){${auth}}else process.exit(97);\n`;
  await writeFile(local, script, { mode: 0o700 });
  const testing = { home, checkout, brewPrefixes: [prefix], sha256: createHash('sha256').update(script).digest('hex'), platform: 'darwin' as const, arch: 'arm64', graceMs: 50 };
  const driver = (extra?: Partial<NonNullable<ClaudeConsoleAccountOptions['testing']>>, configDir?: string) => createClaudeConsoleAccount({ testing: { ...testing, ...extra }, configDir });
  const calls = async () => (await readFile(marker, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { home, local, prefix, work, dir, testing, driver, calls };
}

describe('local Claude Platform account (only inert fake executables)', () => {
  it('runs only the pinned version probe and official auth commands; the caller and workspace cannot inject env, binary or profile', async () => {
    const f = await fixture(`if(args[1]==='status'){${output(active)}}else{process.stdout.write('synthetic-private-output'.repeat(50_000));process.stderr.write('synthetic-private-fallback');}`);
    const decoy = join(f.work, 'ant'); await writeFile(decoy, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(f.home, 'decoy-used'))},'bad');`, { mode: 0o700 });
    const mod = new URL('../src/editor/claude-console-account.ts', import.meta.url).href;
    const body = `import {createClaudeConsoleAccount as create} from ${JSON.stringify(mod)};const a=create({testing:${JSON.stringify(f.testing)}}),s=new AbortController().signal;console.log(JSON.stringify([await a.login(s),await a.check(s)]));`;
    // Build this outer process environment too; do not inspect, replace or restore any real credential variables.
    const { stdout, stderr } = await execute(process.execPath, ['--input-type=module', '-e', body], { cwd: f.work, env: {
      HOME: f.home, PATH: f.work, ANTHROPIC_API_KEY: 'synthetic', ANTHROPIC_AUTH_TOKEN: 'synthetic', ANTHROPIC_BASE_URL: 'https://invalid.test',
      ANTHROPIC_CONSOLE_URL: 'https://invalid.test', ANTHROPIC_CONFIG_DIR: f.work, ANTHROPIC_PROFILE: 'outside', THEIA_ANT_BIN: decoy,
      BROWSER: decoy, HTTPS_PROXY: 'https://invalid.test', CLAUDE_CONFIG_DIR: f.work,
    }, timeout: 8_000 });
    expect(stdout.trim()).toBe('[null,"signed_in"]'); expect(stderr).toBe('');
    const calls = await f.calls(); expect(calls.map(c => c.args)).toEqual([['--version'], ['auth', 'login'], ['--version'], ['auth', 'status']]);
    for (const c of calls) {
      expect(c).toMatchObject({ cwd: f.dir, home: f.home, dir: f.dir, path: '/usr/bin:/bin' });
      // CoreFoundation can add its own text-encoding hint inside the macOS Node fixture.
      expect(c.keys.filter((k: string) => k !== '__CF_USER_TEXT_ENCODING')).toEqual(['ANTHROPIC_CONFIG_DIR', 'ANTHROPIC_PROFILE', 'HOME', 'LC_ALL', 'NO_COLOR', 'PATH', 'TERM']);
      expect(c.devnull).toEqual([true, c.args[1] === 'login', true]);
    }
    for (const p of [dirname(f.dir), f.dir]) expect((await lstat(p)).mode & 0o777).toBe(0o700);
    expect(await lstat(join(f.home, 'decoy-used')).catch(() => null)).toBeNull();
  });

  it.each([
    ['color, identity and expiry do not change local selection', `  Logged in as synthetic@example.invalid\n${active.replace('Profile', '\x1b[32mProfile\x1b[0m')}\n               expires:        expired 3h ago`, 'signed_in'],
    ['active_config source', active.replace('--profile/ANTHROPIC_PROFILE', 'active_config'), 'signed_in'],
    ['a fresh profile', out, 'signed_out'],
    ['logged-out profile', '  (profile "default" configured but not logged in \u2014 run `ant auth login`)', 'signed_out'],
    ['no credential', '  (no credential configured \u2014 set ANTHROPIC_API_KEY or run `ant auth login`)', 'signed_out'],
    ['API key with inactive OAuth', '  (active) * ANTHROPIC_API_KEY                                  TEST-MASKED...\n           * Profile (user_oauth) [via active_config]       TEST-MASKED...', 'different_auth'],
    ['federated profile', active.replace('user_oauth', 'oidc_federation'), 'different_auth'],
    ['cloud auth', '  (active) * Google Cloud                                    Application Default Credentials', 'different_auth'],
    ['bare headline is not authentication', '  Logged in as synthetic@example.invalid', 'failed'],
    ['unexpected credential content alongside OAuth', `${active}\n  unknown credential row`, 'failed'],
    ['contradictory selections', `${out}\n${active}`, 'failed'],
    ['unknown credential marker', active.replace('Profile (user_oauth)', 'Profile (user_oauth) unexpected'), 'failed'],
    ['ambiguous missing marker', active.replace('(active) *', '(active)'), 'failed'],
    ['unreadable is not logged out', '  (credentials unreadable: synthetic diagnostic)', 'provider_setup'],
  ])('%s', async (_name, row, expected) => {
    const f = await fixture(output(row!)); expect(await f.driver().check(fresh())).toBe(expected);
  });

  it('reports the signed-in account and organization for display only after a successful check', async () => {
    const f = await fixture(output(`  Logged in to Studio Org as synthetic@example.invalid\n${active}`)); const d = f.driver();
    expect(await d.describe(fresh())).toBeNull();
    expect(await d.check(fresh())).toBe('signed_in');
    expect(await d.describe(fresh())).toEqual({ org: 'Studio Org', email: 'synthetic@example.invalid' });
    const plain = await fixture(output(`  Logged in as synthetic@example.invalid\n${active}`)); const p = plain.driver();
    await p.check(fresh()); expect(await p.describe(fresh())).toEqual({ email: 'synthetic@example.invalid' });
    const out2 = await fixture(output('  (no credential configured \u2014 set ANTHROPIC_API_KEY or run `ant auth login`)')); const o = out2.driver();
    await o.check(fresh()); expect(await o.describe(fresh())).toBeNull();
  });

  it('rejects truncated, wrong-directory, out-of-section, oversized and nonzero reports', async () => {
    for (const auth of [output(active, false), `env.ANTHROPIC_CONFIG_DIR = '/unrelated'; ${output(active)}`, `console.log('Workspace\\n' + ${JSON.stringify(active)});`,
      `${output(active)} process.stdout.write('X'.repeat(65536));`, `${output(active)} process.stderr.write('synthetic-private-diagnostic');process.exitCode=1;`]) {
      const f = await fixture(auth); expect(await f.driver().check(fresh())).toBe('failed');
    }
  });

  it('checks platform, presence, release digest, exact version, and fixed cask target before auth', async () => {
    const f = await fixture(); expect(await f.driver({ platform: 'linux' }).login(fresh())).toBe('unsupported');
    expect(await f.driver({ arch: 'ppc' }).check(fresh())).toBe('unsupported');
    expect(await f.driver({ sha256: '0'.repeat(64) }).login(fresh())).toBe('unsupported');
    const moved = join(f.work, 'ant'); await rename(f.local, moved); expect(await f.driver().check(fresh())).toBe('not_installed');
    await symlink(moved, f.local); expect(await f.driver().login(fresh())).toBe('unsupported'); await rm(f.local);
    const link = join(f.prefix, 'bin/ant'); await mkdir(dirname(link), { recursive: true }); await symlink(moved, link);
    expect(await f.driver().check(fresh())).toBe('unsupported'); expect(await f.calls()).toEqual([]);
    await rm(link); const cask = join(f.prefix, 'Caskroom/ant/2.16.0/ant'); await mkdir(dirname(cask), { recursive: true }); await rename(moved, cask); await symlink(cask, link);
    expect(await f.driver().check(fresh())).toBe('signed_in');
    await writeFile(f.local, 'corrupt', { mode: 0o700 }); expect(await f.driver().login(fresh())).toBe('unsupported'); // no fallback after mismatch
    const apache = await fixture('', `console.log('Apache Ant(TM) version 1.10.15');`);
    expect(await apache.driver().login(fresh())).toBe('unsupported'); expect((await apache.calls()).map(c => c.args)).toEqual([['--version']]);
  });

  it('does not trust an executable that changes after its version check or has unsafe permissions', async () => {
    const f = await fixture('', `fs.appendFileSync(process.argv[1], '\\n// changed'); console.log('ant version 2.16.0');`);
    await chmod(f.local, 0o777); expect(await f.driver().login(fresh())).toBe('unsupported'); expect(await f.calls()).toEqual([]);
    await chmod(f.local, 0o700); expect(await f.driver().login(fresh())).toBe('unsupported'); expect((await f.calls()).map(c => c.args)).toEqual([['--version']]);
  });

  it('refuses unsafe private directory permissions, intermediate symlinks, arbitrary workspace and relative overrides', async () => {
    const f = await fixture();
    for (const p of [f.work, 'local', join(f.home, '.config/anthropic')]) expect(await f.driver({}, p).check(fresh())).toBe('provider_setup');
    await mkdir(dirname(dirname(f.dir)), { recursive: true }); await symlink(f.work, dirname(f.dir));
    expect(await f.driver().login(fresh())).toBe('provider_setup'); await rm(dirname(f.dir));
    await mkdir(dirname(f.dir), { mode: 0o700 }); await mkdir(f.dir, { mode: 0o755 }); await chmod(f.dir, 0o755);
    expect(await f.driver().check(fresh())).toBe('provider_setup'); expect(await f.calls()).toEqual([]);
  });

  const stalls = `process.on('SIGTERM',()=>{fs.writeFileSync(env.HOME+'/term','yes')});fs.writeFileSync(env.HOME+'/pid',String(process.pid));setInterval(()=>{},500);`;
  it('cancels before spawn, then TERM/KILLs a running login ignoring TERM', async () => {
    const f = await fixture(stalls), a = f.driver();
    expect(await a.check(AbortSignal.abort())).toBe('cancelled'); expect(await f.calls()).toEqual([]);
    const ac = new AbortController(), job = a.login(ac.signal);
    const pid = await vi.waitFor(async () => Number(await readFile(join(f.home, 'pid'), 'utf8')), { timeout: 3000 });
    ac.abort(); expect(await job).toBe('cancelled'); expect(await readFile(join(f.home, 'term'), 'utf8')).toBe('yes');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  });
  it('times out an uncooperative check and bounds version probing independently of the login deadline', async () => {
    const f = await fixture(stalls); expect(await f.driver({ checkMs: 1500 }).check(fresh())).toBe('timed_out');
    const pid = Number(await readFile(join(f.home, 'pid'), 'utf8')); await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    const v = await fixture('', stalls); expect(await v.driver({ versionMs: 500 }).login(fresh())).toBe('timed_out');
    expect((await v.calls()).map(c => c.args)).toEqual([['--version']]);
  });
});
