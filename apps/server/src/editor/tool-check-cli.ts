/** `pnpm theia tools check [--json] [--tool name] [--skip-models]`: runs tool-check.ts in-process.
 * No server is needed: it builds the registry on a temp data root with a synthetic FFmpeg project, so it never touches
 * the real data folder or a running editor. Exit code 0 = no failing item, 1 = at least one fail, 2 = usage. */
import { formatReport, runToolCheck } from './tool-check.ts';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const toolIdx = args.indexOf('--tool');
const tool = toolIdx >= 0 ? args[toolIdx + 1] : undefined;
if (toolIdx >= 0 && (!tool || tool.startsWith('--'))) { process.stderr.write('usage: pnpm theia tools check [--json] [--tool <name>] [--skip-models]\n'); process.exit(2); }
try {
  const report = await runToolCheck({ ...(tool ? { tool } : {}), ...(flag('--skip-models') ? { skipModels: true } : {}) });
  process.stdout.write(flag('--json') ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
  process.exit(report.summary.findings_fail > 0 ? 1 : 0);
} catch (e) {
  process.stderr.write(`tool check could not run: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
}
