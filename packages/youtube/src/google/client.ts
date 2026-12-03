// HTTP core of the Google YouTube implementation (C12, WS5a). Every request to the Data API or the Analytics API
// goes through GoogleClient.call, which prices it and reports it to the CallMeter before the request leaves, so a
// quota ledger built on the meter has exactly one row per HTTP request (AC14).
export type ApiName = "data" | "analytics";

/** Quota bucket a method draws on (S3 section 4). */
export type QuotaBucket = "shared" | "upload" | "search" | "analytics";

export interface MethodPrice {
  api: ApiName;
  bucket: QuotaBucket;
  /** Units of the bucket one HTTP request costs. */
  units: number;
}

/**
 * Price of every HTTP request this implementation can send. Source: S3 section 4 (Google quota table, fetched
 * 2026-11-14). videos.insert costs one call of the 100/day upload bucket for the whole resumable session; the
 * session's byte and status requests are recorded at 0 units so the ledger still has one row per request.
 */
export const METHOD_PRICES = {
  "videos.insert": { api: "data", bucket: "upload", units: 1 },
  "videos.insert.chunk": { api: "data", bucket: "upload", units: 0 },
  "videos.insert.status": { api: "data", bucket: "upload", units: 0 },
  "videos.list": { api: "data", bucket: "shared", units: 1 },
  "videos.update": { api: "data", bucket: "shared", units: 50 },
  "videos.delete": { api: "data", bucket: "shared", units: 50 },
  "thumbnails.set": { api: "data", bucket: "shared", units: 50 },
  "captions.list": { api: "data", bucket: "shared", units: 50 },
  "captions.insert": { api: "data", bucket: "shared", units: 400 },
  "captions.update": { api: "data", bucket: "shared", units: 450 },
  "commentThreads.list": { api: "data", bucket: "shared", units: 1 },
  "commentThreads.insert": { api: "data", bucket: "shared", units: 50 },
  "channels.list": { api: "data", bucket: "shared", units: 1 },
  "playlistItems.list": { api: "data", bucket: "shared", units: 1 },
  "channelSections.list": { api: "data", bucket: "shared", units: 1 },
  "search.list": { api: "data", bucket: "search", units: 1 },
  "youtubeAnalytics.reports.query": { api: "analytics", bucket: "analytics", units: 1 },
} as const satisfies Record<string, MethodPrice>;

export type ApiMethod = keyof typeof METHOD_PRICES;

export interface ApiCall {
  api: ApiName;
  method: ApiMethod;
  bucket: QuotaBucket;
  units: number;
}

/**
 * Called once per HTTP request, before it is sent. Throwing aborts the request (the publishing ledger throws when a
 * call has no ledger purpose, so an unpriced call cannot happen).
 */
export type CallMeter = (call: ApiCall) => void;

export interface AccessTokenProvider {
  /** A valid OAuth access token. Never logged. */
  accessToken(): Promise<string>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface GoogleClientOptions {
  auth: AccessTokenProvider;
  meter: CallMeter;
  fetch?: FetchLike;
}

export const DATA_BASE = "https://www.googleapis.com/youtube/v3";
export const UPLOAD_BASE = "https://www.googleapis.com/upload/youtube/v3";
export const ANALYTICS_BASE = "https://youtubeanalytics.googleapis.com/v2";

/** An HTTP error answer from Google. `status` is the HTTP status; `reason` is error.errors[0].reason when present. */
export class YouTubeApiError extends Error {
  readonly status: number;
  readonly reason: string | null;
  readonly method: ApiMethod;
  constructor(method: ApiMethod, status: number, reason: string | null, message: string) {
    super(`${method} failed with HTTP ${status}${reason ? ` (${reason})` : ""}: ${message}`);
    this.name = "YouTubeApiError";
    this.status = status;
    this.reason = reason;
    this.method = method;
  }
}

/** A definitive answer that the request was rejected and nothing changed (4xx other than 408/429). */
export function isDefinitiveRejection(err: unknown): boolean {
  return err instanceof YouTubeApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
}

export interface CallOptions {
  httpMethod: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: BodyInit;
  /** HTTP statuses that are returned to the caller instead of raising (e.g. 308 for resumable uploads). */
  passStatuses?: number[];
}

export class GoogleClient {
  readonly #auth: AccessTokenProvider;
  readonly #meter: CallMeter;
  readonly #fetch: FetchLike;

  constructor(opts: GoogleClientOptions) {
    this.#auth = opts.auth;
    this.#meter = opts.meter;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  /** One priced HTTP request. Raises YouTubeApiError on a non-2xx status not listed in passStatuses. */
  async call(method: ApiMethod, opts: CallOptions): Promise<Response> {
    const price = METHOD_PRICES[method];
    const url = new URL(opts.url);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const token = await this.#auth.accessToken();
    this.#meter({ api: price.api, method, bucket: price.bucket, units: price.units });
    const res = await this.#fetch(url.toString(), {
      method: opts.httpMethod,
      headers: { ...opts.headers, authorization: `Bearer ${token}` },
      body: opts.body,
      redirect: "manual",
    });
    if ((res.status >= 200 && res.status < 300) || opts.passStatuses?.includes(res.status)) return res;
    throw await apiError(method, res);
  }

  async json<T>(method: ApiMethod, opts: CallOptions): Promise<T> {
    const res = await this.call(method, opts);
    return (await res.json()) as T;
  }
}

async function apiError(method: ApiMethod, res: Response): Promise<YouTubeApiError> {
  let reason: string | null = null;
  let message = res.statusText || "error";
  try {
    const body = (await res.json()) as { error?: { message?: string; errors?: { reason?: string }[] } };
    reason = body.error?.errors?.[0]?.reason ?? null;
    if (body.error?.message) message = body.error.message;
  } catch {
    // Non-JSON error body: keep the status text.
  }
  return new YouTubeApiError(method, res.status, reason, message);
}
