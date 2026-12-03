// The IC3 request log: one line per YouTube/Google request, independent of quota_ledger, so AC14 compares two
// separate counts. Real run: a wrapper around the process's global fetch (GoogleClient and KeychainOAuth resolve
// `fetch` at call time) records the quota method, never a URL query, header, token or body other than the privacy a
// videos.update asks for. Fake run: the FakeYouTube request list, mapped to the same quota methods.
import { appendFileSync } from "node:fs";
import type { FakeRequest } from "@studio/youtube/fake";
import { FAKE_METHOD } from "../src/youtube.ts";
import type { LoggedRequest } from "./checks.ts";

/** The quota method of a Google request (packages/youtube/src/google/client.ts METHOD_PRICES names), or oauth.* / other. */
export function googleMethod(url: URL, httpMethod: string, headers: Headers): string {
  const m = httpMethod.toUpperCase();
  if (url.hostname === "oauth2.googleapis.com") return url.pathname === "/tokeninfo" ? "oauth.tokeninfo" : "oauth.token";
  if (url.hostname === "youtubeanalytics.googleapis.com") return "youtubeAnalytics.reports.query";
  const upload = url.pathname.startsWith("/upload/youtube/v3/");
  const resource = url.pathname.replace(/^\/(upload\/)?youtube\/v3\//, "");
  if (upload && resource === "videos") {
    if (m === "POST") return "videos.insert";
    return /^bytes \*\//.test(headers.get("content-range") ?? "") ? "videos.insert.status" : "videos.insert.chunk";
  }
  if (resource === "thumbnails/set") return "thumbnails.set";
  if (resource === "captions") return m === "GET" ? "captions.list" : m === "PUT" ? "captions.update" : m === "DELETE" ? "captions.delete" : "captions.insert";
  if (resource === "videos") return m === "GET" ? "videos.list" : m === "PUT" ? "videos.update" : m === "DELETE" ? "videos.delete" : "videos.other";
  if (resource === "commentThreads") return m === "POST" ? "commentThreads.insert" : "commentThreads.list";
  if (["channels", "playlistItems", "channelSections", "search"].includes(resource) && m === "GET") return `${resource}.list`;
  return `other ${m} ${url.hostname}${url.pathname}`;
}

const isGoogle = (host: string) => host === "googleapis.com" || host.endsWith(".googleapis.com");

function privacyOf(method: string, body: unknown): string | null {
  if (method !== "videos.update" || typeof body !== "string") return null;
  try {
    const p = (JSON.parse(body) as { status?: { privacyStatus?: unknown } }).status?.privacyStatus;
    return typeof p === "string" ? p : null;
  } catch {
    return null;
  }
}

export interface GoogleRequestLog {
  entries: LoggedRequest[];
  uninstall(): void;
}

/**
 * Wraps globalThis.fetch; every request to *.googleapis.com is appended to `file` and kept in `entries`. On --resume
 * the log already holds `seqFrom` lines of the run's earlier processes; seq continues after them.
 */
export function installGoogleRequestLog(file: string, o: { seqFrom?: number } = {}): GoogleRequestLog {
  const seqFrom = o.seqFrom ?? 0;
  const original = globalThis.fetch;
  const entries: LoggedRequest[] = [];
  const wrapped: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    if (isGoogle(url.hostname)) {
      const httpMethod = init?.method ?? req?.method ?? "GET";
      const method = googleMethod(url, httpMethod, new Headers(init?.headers ?? req?.headers));
      const entry: LoggedRequest = { method, privacy: privacyOf(method, init?.body) };
      entries.push(entry);
      appendFileSync(file, `${JSON.stringify({ seq: seqFrom + entries.length, at: new Date().toISOString(), http: httpMethod, ...entry })}\n`);
    }
    return original(input, init);
  };
  globalThis.fetch = wrapped;
  return { entries, uninstall: () => void (globalThis.fetch = original) };
}

/** The FakeYouTube request list as quota methods; videos.update keeps the privacy it set. */
export function fakeRequests(requests: FakeRequest[]): LoggedRequest[] {
  return requests.map((r) => ({ method: FAKE_METHOD[r.endpoint], privacy: r.endpoint === "videos.update" && typeof r.args.privacyStatus === "string" ? r.args.privacyStatus : null }));
}
