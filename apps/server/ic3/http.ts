// The `pnpm ic3` runner's requests to its own server. Every request has a timeout (30 s by default), so a server that
// accepts the connection and never answers counts as one failed poll pass instead of hanging the wait; a request is
// also cut short when `signal` aborts (the run is stopping).
import { STUDIO_CLIENT_HEADERS } from "../src/local-guard.ts";

export const REQUEST_TIMEOUT_MS = 30_000;

export type ServerHttp = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export function serverHttp(base: () => string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): ServerHttp {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    let text: string;
    let status: number;
    try {
      const res = await fetch(`${base()}${path}`, {
        method,
        headers: body === undefined ? { ...STUDIO_CLIENT_HEADERS } : { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      if (timeout.aborted) throw new Error(`${method} ${path} got no answer within ${timeoutMs / 1000} s`);
      throw err;
    }
    if (status < 200 || status >= 300) throw new Error(`${method} ${path} answered ${status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  };
}
