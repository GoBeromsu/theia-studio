// OAuth access for the Google implementation (C12, WS5a). The refresh credential lives only in the macOS login
// keychain, put there once by the orchestrator in the setup step (plan 5.2 step 2). The app has no login screen
// and no auth flow: it reads the keychain item, refreshes an access token in memory and never writes, prints or
// logs any token value.
import { execFile } from "node:child_process";
import type { AccessTokenProvider, FetchLike } from "./client.ts";

/** Scopes the app needs (S3 section 3). */
export const REQUIRED_SCOPES = [
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
] as const;

export interface KeychainItem {
  service: string;
  account: string;
}

/** Generic-password item holding the OAuth credential JSON. */
export const DEFAULT_KEYCHAIN_ITEM: KeychainItem = { service: "youtube-agent-studio", account: "youtube-oauth" };

const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

/**
 * Accepted keychain secret shapes: Google's authorized_user JSON ({client_id, client_secret, refresh_token}) and the
 * google-auth token.json shape (same keys plus token, token_uri, scopes, expiry).
 */
interface StoredCredential {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  token_uri?: string;
}

export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialError";
  }
}

export type SecretReader = (item: KeychainItem) => Promise<string>;

/** Reads a generic password with /usr/bin/security. The value goes to the caller only, never to a log. */
export const readKeychainSecret: SecretReader = (item) =>
  new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", item.service, "-a", item.account, "-w"],
      { encoding: "utf8", maxBuffer: 1 << 20 },
      (err, stdout) => {
        if (err) {
          const code = (err as { code?: unknown }).code;
          const what = code === 44 ? "not found" : `unreadable (exit ${String(code)})`;
          reject(new CredentialError(`keychain item service=${item.service} account=${item.account} ${what}`));
          return;
        }
        resolve(stdout.replace(/\n$/, ""));
      },
    );
  });

function parseCredential(secret: string, item: KeychainItem): StoredCredential {
  let raw: unknown;
  try {
    raw = JSON.parse(secret);
  } catch {
    throw new CredentialError(`keychain item service=${item.service} is not JSON`);
  }
  const o = raw as Partial<StoredCredential>;
  const missing = (["client_id", "client_secret", "refresh_token"] as const).filter((k) => typeof o[k] !== "string" || o[k] === "");
  if (missing.length > 0) throw new CredentialError(`keychain item service=${item.service} lacks ${missing.join(", ")}`);
  return o as StoredCredential;
}

export interface KeychainOAuthOptions {
  item?: KeychainItem;
  readSecret?: SecretReader;
  fetch?: FetchLike;
  now?: () => number;
}

/** AccessTokenProvider backed by the keychain refresh credential; caches the access token in memory only. */
export class KeychainOAuth implements AccessTokenProvider {
  readonly #item: KeychainItem;
  readonly #readSecret: SecretReader;
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  #cached: { token: string; expiresAt: number } | null = null;
  #inflight: Promise<string> | null = null;

  constructor(opts: KeychainOAuthOptions = {}) {
    this.#item = opts.item ?? DEFAULT_KEYCHAIN_ITEM;
    this.#readSecret = opts.readSecret ?? readKeychainSecret;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#now = opts.now ?? Date.now;
  }

  async accessToken(): Promise<string> {
    if (this.#cached && this.#cached.expiresAt - 60_000 > this.#now()) return this.#cached.token;
    this.#inflight ??= this.#refresh().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  async #refresh(): Promise<string> {
    const cred = parseCredential(await this.#readSecret(this.#item), this.#item);
    const res = await this.#fetch(cred.token_uri ?? DEFAULT_TOKEN_URI, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: cred.client_id,
        client_secret: cred.client_secret,
        refresh_token: cred.refresh_token,
      }).toString(),
    });
    if (!res.ok) {
      let reason = "";
      try {
        reason = ((await res.json()) as { error?: string }).error ?? "";
      } catch {
        // keep empty
      }
      // invalid_grant: refresh token expired or revoked (R9); the orchestrator re-consents through aside.
      throw new CredentialError(`OAuth refresh failed with HTTP ${res.status}${reason ? ` (${reason})` : ""}`);
    }
    const body = (await res.json()) as { access_token?: string; expires_in?: number; scope?: string };
    if (!body.access_token) throw new CredentialError("OAuth refresh answer has no access token");
    if (typeof body.scope === "string") {
      const granted = new Set(body.scope.split(/\s+/));
      const missing = REQUIRED_SCOPES.filter((s) => !granted.has(s));
      if (missing.length > 0) throw new CredentialError(`OAuth token lacks scopes: ${missing.join(" ")}`);
    }
    this.#cached = { token: body.access_token, expiresAt: this.#now() + (body.expires_in ?? 3600) * 1000 };
    return body.access_token;
  }
}
