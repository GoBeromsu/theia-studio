/** Cutroom MCP endpoint: POST /mcp, JSON-RPC 2.0 over Streamable HTTP with a single JSON response (no SSE,
 * no sessions). Methods: initialize, ping, tools/list, tools/call. Notifications (no id) get 202 and an empty body.
 * Loopback only: the server binds to 127.0.0.1 and its local guard checks Host; this file additionally refuses any
 * Origin that is not a loopback address (DNS-rebinding guard) and bodies over 1 MB. Modelled on Editroom's MCPServer. */
import type { FastifyInstance } from 'fastify';
import type { EditorToolset, ToolError } from './tools.ts';

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_MAX_BODY = 1_048_576;
const INSTRUCTIONS =
  'Cutroom is a local video editor. Work on a draft: list_projects -> create_draft -> get_project -> (analyze_silence / analyze_loudness / get_captions) -> ' +
  'apply_commands with dry_run true -> apply_commands -> render -> render_status. Times are integer milliseconds; *_ms in commands is sequence time. ' +
  'Errors are {code, path, hint}: follow the hint. list_commands returns the full edit vocabulary with schemas.';

const loopbackOrigin = (origin: string) => {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname); } catch { return false; }
};
type Id = string | number | null;
const rpcError = (id: Id, code: number, message: string, data?: unknown) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: '2.0', id, result });
const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function registerEditorMcp(app: FastifyInstance, toolset: EditorToolset) {
  app.register(async (mcp) => {
    // Keep the raw text so a malformed body is answered as JSON-RPC -32700 rather than a framework error.
    mcp.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: MCP_MAX_BODY }, (_req, body, done) => done(null, body));
    mcp.addHook('onRequest', async (req, reply) => {
      const origin = req.headers.origin;
      if (origin !== undefined && !loopbackOrigin(origin))
        return reply.code(403).send({ error: { code: 'cross_origin', path: 'Origin', hint: 'the Cutroom MCP endpoint only answers local clients; call it from this computer without a browser Origin' } });
    });
    for (const method of ['GET', 'DELETE'] as const)
      mcp.route({ method, url: '/mcp', handler: async (_req, reply) =>
        reply.code(405).header('Allow', 'POST').send({ error: { code: 'method_not_allowed', path: '', hint: 'POST JSON-RPC 2.0 messages to /mcp; this server does not open an SSE stream' } }) });
    mcp.post('/mcp', { bodyLimit: MCP_MAX_BODY }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      let message: unknown;
      try { message = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
      catch { return reply.code(400).send(rpcError(null, -32700, 'Parse error: the body is not valid JSON')); }
      if (!plain(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
        return reply.code(400).send(rpcError(null, -32600, 'Invalid Request: send one JSON-RPC 2.0 object with "jsonrpc":"2.0" and a "method" (batches are not supported)'));
      const hasId = typeof message.id === 'string' || typeof message.id === 'number';
      if (!hasId) return reply.code(202).send(); // notification (e.g. notifications/initialized): accepted, nothing to answer
      const id = message.id as string | number;
      const params = plain(message.params) ? message.params : {};
      switch (message.method) {
        case 'initialize': {
          const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
          const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
          return rpcResult(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cutroom', title: 'Cutroom', version: '1.0.0' }, instructions: INSTRUCTIONS });
        }
        case 'ping':
          return rpcResult(id, {});
        case 'tools/list':
          return rpcResult(id, {
            tools: toolset.list().map((t) => ({
              name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
              annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: t.destructive, openWorldHint: false },
            })),
          });
        case 'tools/call': {
          if (typeof params.name !== 'string' || !toolset.tools.some((t) => t.name === params.name))
            return rpcError(id, -32602, `Unknown tool: ${String(params.name).slice(0, 60)}`, { code: 'unknown_tool', path: 'name', hint: `name must be one of: ${toolset.tools.map((t) => t.name).join(', ')}` });
          let body: Record<string, unknown>; let isError = false;
          try { body = await toolset.call(params.name, params.arguments ?? {}); }
          catch (e) {
            if (!(e instanceof Error) || e.name !== 'ToolError') throw e; // toolset.call only throws ToolError
            body = { error: (e as ToolError).failure }; isError = true;
          }
          return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError });
        }
        default:
          return rpcError(id, -32601, `Method not found: ${message.method.slice(0, 60)}`);
      }
    });
  });
}
