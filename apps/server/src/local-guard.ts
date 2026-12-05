// Local-only request guard (DNS rebinding and cross-site writes). The server has no auth (C7), so it must not answer
// a page that reached it through a rebound DNS name, and no cross-site page may write through it:
//   - every request's Host must be 127.0.0.1:<port>, localhost:<port> or, on a server bound to ::1, [::1]:<port>,
//     where <port> is the port the request arrived on;
//   - every non-GET/HEAD request must carry either an Origin of the server itself (http://<allowed host>) or the
//     STUDIO_CLIENT_HEADER the web UI and the runners send. A cross-site page cannot set a custom header without a
//     CORS preflight, which this server never grants.
import type { FastifyInstance, FastifyRequest } from "fastify";

export const STUDIO_CLIENT_HEADER = "x-studio-client";
export const STUDIO_CLIENT_VALUE = "web";
/** What the CLI, MCP clients and other local agents send. It passes the cross-site guard only for editor tools and
 * never for a publishing route: uploading and the public switch belong to the person at the editor. A local process
 * can still forge "web", so the live public switch also asks through a native macOS dialog (owner-confirm.ts). */
export const STUDIO_AGENT_VALUE = "agent";
const AGENT_PATHS = /^\/(mcp|editor)(\/|$)/;
const OWNER_ONLY = /^\/editor\/(publish(\/|$)|thumbnails\/[^/]+\/publish(\/|$))/;
const pathOf = (url: string) => url.split("?")[0] ?? "";
const ACCOUNT_PATH = /^\/editor\/accounts(?:\/|$)/;

/** Accounts are not an agent tool. Vite proxies the UI's same-origin /api requests to the API on a second
 * port. A custom header by itself is not the owner's identity; still require provider consent in the browser. */
function ownerAccountRequest(req: FastifyRequest, hosts: string[]): boolean {
  if (req.headers[STUDIO_CLIENT_HEADER] !== STUDIO_CLIENT_VALUE) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true; // same-origin GET or a local non-browser client
  const webPort = process.env.STUDIO_WEB_PORT ?? '5173';
  const allowed = new Set(hosts.map(h => `http://${h}`));
  if (/^\d{1,5}$/.test(webPort)) for (const address of ['127.0.0.1', 'localhost', '[::1]']) allowed.add(`http://${address}:${webPort}`);
  return allowed.has(origin);
}
/** The header set the web UI (apps/web/src/lib/api.ts) and the IC runners send. */
export const STUDIO_CLIENT_HEADERS: Record<string, string> = { [STUDIO_CLIENT_HEADER]: STUDIO_CLIENT_VALUE };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Host header values this request may carry: the loopback names with the port the request arrived on. */
export function allowedHosts(req: FastifyRequest): string[] {
  const port = req.socket.localPort;
  if (port === undefined) return [];
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (req.socket.localAddress === "::1") hosts.push(`[::1]:${port}`);
  return hosts;
}

/** Null when the request may proceed, or the refusal (status, code, message). */
export function refuseNonLocal(req: FastifyRequest): { status: number; code: string; message: string } | null {
  const hosts = allowedHosts(req);
  const host = (req.headers.host ?? "").toLowerCase();
  if (!hosts.includes(host)) return { status: 421, code: "bad_host", message: `Host ${JSON.stringify(req.headers.host ?? "")} is not this local server` };
  const client = req.headers[STUDIO_CLIENT_HEADER];
  const path = pathOf(req.url);
  if (ACCOUNT_PATH.test(path) && !ownerAccountRequest(req, hosts))
    return { status: 403, code: 'owner_only', message: 'Account settings are only available in the local Theia editor.' };
  if (client === STUDIO_AGENT_VALUE && OWNER_ONLY.test(path))
    return { status: 403, code: "owner_only", message: "Publishing is confirmed by the person in the editor; agents and the CLI cannot call it" };
  if (SAFE_METHODS.has(req.method)) return null;
  if (client === STUDIO_AGENT_VALUE && AGENT_PATHS.test(path)) return null;
  if (client === STUDIO_CLIENT_VALUE) return null;
  const origin = req.headers.origin;
  if (origin !== undefined && hosts.some((h) => origin.toLowerCase() === `http://${h}`)) return null;
  return { status: 403, code: "cross_origin", message: `${req.method} needs the ${STUDIO_CLIENT_HEADER}: ${STUDIO_CLIENT_VALUE} header or an Origin of this server` };
}

export function registerLocalGuard(app: FastifyInstance): void {
  app.addHook("onRequest", async (req, reply) => {
    const refusal = refuseNonLocal(req);
    if (refusal) return reply.code(refusal.status).send({ error: { code: refusal.code, message: refusal.message } });
  });
}
