// AC20 logging proxy (docs/briefs/ic2.md): the worker CLIs get HTTPS_PROXY/HTTP_PROXY pointing here, and every
// connection they (or anything they start) open through it is logged with its host. Hosts on the AC20 list are
// logged and refused, so even a worker that broke out of its sandbox could not reach Google or Studio from IC2.
// Measured without root; the plan's `studio-worker` user + `pf` count is the stronger measurement (docs/IC2.md).
// The proxy sees only traffic that honours HTTPS_PROXY/HTTP_PROXY. A direct connection never reaches it; what blocks
// that is the worker sandbox's network setting (network: "none"), not this proxy.
import { appendFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

/** youtube.com, google.com and googleapis.com with every subdomain (studio, accounts, www.googleapis, ...). */
export const AC20_HOSTS = [/(^|\.)youtube\.com$/i, /(^|\.)google\.com$/i, /(^|\.)googleapis\.com$/i];
/** A fully qualified name ("studio.youtube.com.") and a bracketed or case-changed host match too. */
export const isAc20Host = (host: string) => {
  const name = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return AC20_HOSTS.some((re) => re.test(name));
};

export interface ProxyHit {
  at: string;
  method: string;
  host: string;
  port: number;
  refused: boolean;
}

export interface LoggingProxy {
  url: string;
  hits: ProxyHit[];
  close(): Promise<void>;
}

export async function startLoggingProxy(logFile: string): Promise<LoggingProxy> {
  const hits: ProxyHit[] = [];
  const note = (method: string, host: string, port: number): ProxyHit => {
    const hit = { at: new Date().toISOString(), method, host, port, refused: isAc20Host(host) };
    hits.push(hit);
    appendFileSync(logFile, `${JSON.stringify(hit)}\n`);
    return hit;
  };
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    // Plain HTTP through the proxy: absolute-form URL.
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const hit = note(req.method ?? "GET", target.hostname, Number(target.port || 80));
    if (hit.refused) {
      res.writeHead(403).end("refused by the IC2 logging proxy");
      return;
    }
    const up = httpRequest({ host: target.hostname, port: target.port || 80, path: `${target.pathname}${target.search}`, method: req.method, headers: req.headers }, (r: IncomingMessage) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    req.pipe(up);
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const [host = "", portText = "443"] = (req.url ?? "").split(/:(?=\d+$)/);
    const hit = note("CONNECT", host, Number(portText));
    if (hit.refused) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect(Number(portText), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream).add(client);
    const drop = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on("error", drop);
    client.on("error", drop);
    upstream.on("close", () => sockets.delete(upstream));
    client.on("close", () => sockets.delete(client));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}
