#!/usr/bin/env node
// Cutroom tool CLI: a thin client of the local Cutroom server's tool routes (apps/server/src/editor/tools.ts).
//   pnpm cutroom tools                      list every tool with its input schema
//   pnpm cutroom call <tool> '<json>'       run one tool (arguments: inline JSON, @file.json, or - for stdin)
//   pnpm cutroom mcp-config                 PRINT MCP connection snippets (never writes any config file)
// Prints JSON on stdout. Exit codes: 0 ok, 1 tool error ({error:{code,path,hint}}), 2 usage or connection problem.
import { readFileSync } from 'node:fs';
import { runWorkflow, workflowUsage } from './cutroom-workflow.mjs';

const base = (process.env.STUDIO_API_URL || 'http://127.0.0.1:4317').replace(/\/+$/, '');
const headers = { 'x-studio-client': 'agent' }; // tools only: the server refuses this identity on every publishing route
const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const usage = (message) => {
  if (message) process.stderr.write(`${message}\n\n`);
  process.stderr.write(
    [
      'Usage:',
      '  pnpm cutroom tools                    list tools (name, title, schema, readOnly, destructive)',
      "  pnpm cutroom call <tool> ['<json>']   run a tool; arguments as inline JSON, @file.json, or - (stdin)",
      workflowUsage,
      '  pnpm cutroom mcp-config               print MCP config snippets for Claude Code and Codex',
      '',
      `Server: ${base} (set STUDIO_API_URL to change it). Start it with: pnpm dev`,
      '',
    ].join('\n'),
  );
  process.exit(2);
};
async function request(path, init) {
  let res;
  try {
    res = await fetch(`${base}${path}`, init);
  } catch {
    print({ error: { code: 'server_unreachable', path: 'STUDIO_API_URL', hint: `no Cutroom server answered at ${base}; start it with "pnpm dev" or set STUDIO_API_URL` } });
    process.exit(2);
  }
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: { code: 'bad_response', path: '', hint: `the server answered HTTP ${res.status} without JSON; is ${base} a Cutroom server with the tool routes (restart it after updating)?` } };
  }
  return { ok: res.ok, body };
}
function mcpConfig() {
  const url = `${base}/mcp`;
  process.stdout.write(
    [
      '# Cutroom MCP server (Streamable HTTP, local only). Nothing was written; copy what you need.',
      '# The Cutroom server must be running (pnpm dev). The header passes the server\'s local write guard.',
      '',
      '# Claude Code',
      `claude mcp add --transport http cutroom ${url} --header "x-studio-client: agent"`,
      '',
      '# Codex: add to ~/.codex/config.toml',
      '[mcp_servers.cutroom]',
      `url = "${url}"`,
      'http_headers = { "x-studio-client" = "agent" }',
      '',
      '# Any other MCP client (JSON)',
      JSON.stringify({ mcpServers: { cutroom: { type: 'http', url, headers } } }, null, 2),
      '',
    ].join('\n'),
  );
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'workflow') {
  const result = await runWorkflow(rest,base); print(result); process.exitCode = result.error ? 1 : 0;
} else if (command === 'tools') {
  const r = await request('/editor/tools', { headers });
  print(r.body);
  process.exitCode = r.ok ? 0 : 1;
} else if (command === 'call') {
  const [tool, raw] = rest;
  if (!tool) usage('call needs a tool name.');
  let text = raw ?? '{}';
  try {
    if (text === '-') text = readFileSync(0, 'utf8');
    else if (text.startsWith('@')) text = readFileSync(text.slice(1), 'utf8');
  } catch {
    usage(`could not read the arguments from ${raw}.`);
  }
  let args;
  try {
    args = JSON.parse(text);
  } catch {
    usage('the arguments are not valid JSON. Quote them for your shell, e.g. \'{"project_id":"..."}\'.');
  }
  const r = await request(`/editor/tools/${encodeURIComponent(tool)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(args) });
  print(r.body);
  process.exitCode = r.ok && !(r.body && typeof r.body === 'object' && 'error' in r.body) ? 0 : 1;
} else if (command === 'mcp-config') {
  mcpConfig();
} else {
  usage(command && command !== 'help' && command !== '--help' && command !== '-h' ? `unknown command: ${command}` : '');
}
