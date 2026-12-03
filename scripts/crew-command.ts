// Offline crew command CLI: the same deterministic functions as the crew tools (no server, no model, no provider).
//   node scripts/crew-command.ts capabilities
//   node scripts/crew-command.ts route '<prompt>' [--roles cut,audio]
//   node scripts/crew-command.ts presets [--root DIR]
//   node scripts/crew-command.ts exec '<command json>' [--dry-run] [--root DIR]
// Root: --root, else STUDIO_DATA_ROOT, else ~/StudioData/cutroom (the server's default). Output: JSON on stdout.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { crewCapabilities } from '../contracts/crew-command.ts';
import { executeCrewCommand } from '../apps/server/src/editor/crew-command-tools.ts';

export function crewCli(argv: string[], env: Record<string, string | undefined> = process.env): { code: number; out: unknown } {
  const { values: v, positionals: [action, arg] } = parseArgs({ args: argv, allowPositionals: true, options: { root: { type: 'string' }, roles: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  const root = v.root ?? env.STUDIO_DATA_ROOT ?? join(homedir(), 'StudioData', 'cutroom');
  try {
    if (action === 'capabilities') return { code: 0, out: crewCapabilities() };
    if (action === 'route' && arg) return { code: 0, out: executeCrewCommand(root, { kind: 'route', prompt: arg, ...(v.roles ? { roles: v.roles.split(',') } : {}) }) };
    if (action === 'presets') return { code: 0, out: executeCrewCommand(root, { kind: 'list_presets' }) };
    if (action === 'exec' && arg) return { code: 0, out: executeCrewCommand(root, JSON.parse(arg), { dryRun: v['dry-run'] }) };
    return { code: 2, out: { error: { code: 'usage', hint: 'crew-command capabilities | route <prompt> [--roles a,b] | presets | exec <json> [--dry-run] [--root DIR]' } } };
  } catch (e) {
    const x = e as { code?: string; message?: string };
    return { code: 1, out: { error: { code: x.code ?? 'failed', hint: x.message ?? String(e) } } };
  }
}
// pathToFileURL percent-encodes the path, so a checkout under a folder with spaces or non-ASCII names still runs.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = crewCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(r.out, null, 2) + '\n'); process.exitCode = r.code;
}
