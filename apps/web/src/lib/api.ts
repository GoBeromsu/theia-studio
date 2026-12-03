// The only write path of the web app: C7 REST under /api (vite proxies /api to the server). No auth header and no
// login exist (plan C7, principle 5); every request carries the studio client header, which the server's local guard
// requires on writes (a cross-site page cannot send it without a CORS preflight).
import type { ApiError as ApiErrorBody } from "@studio/contracts";

export const API_BASE = "/api";
/** Mirrors apps/server/src/local-guard.ts STUDIO_CLIENT_HEADER / STUDIO_CLIENT_VALUE. */
export const STUDIO_CLIENT_HEADERS = { "x-studio-client": "web" } as const;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, body: ApiErrorBody | null, fallback: string) {
    super(body?.error.message ?? fallback);
    this.status = status;
    this.code = body?.error.code ?? null;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { ...STUDIO_CLIENT_HEADERS } };
  if (body !== undefined) {
    init.headers = { ...STUDIO_CLIENT_HEADERS, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${API_BASE}${path}`, init);
  const text = await res.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  if (!res.ok) throw new ApiError(res.status, parsed as ApiErrorBody | null, `${method} ${path} failed with ${res.status}`);
  return parsed as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  /** DELETE may carry a JSON body (e.g. DELETE /insight/folders/:id/items names the item to remove). */
  delete: <T>(path: string, body?: unknown) => request<T>("DELETE", path, body),
};

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
