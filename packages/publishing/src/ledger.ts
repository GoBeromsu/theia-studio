// quota_ledger (C4, WS5a): one row per HTTP request to a Google API, priced by the YouTube implementation's meter
// (packages/youtube/src/google/client.ts METHOD_PRICES), tagged with the purpose and publish action of the code
// path that caused it. A request outside a ledger context is refused before it is sent, so the ledger cannot miss
// a call (AC14: ledger rows = real request count).
import { AsyncLocalStorage } from "node:async_hooks";
import type { ApiCall } from "@studio/youtube/google/client";
import { isoNow, newId, pacificDay, rows, run, type SqlDb } from "./db.ts";

export type QuotaPurpose = "publish" | "readback" | "privacy_watch" | "insight" | "discover";

export interface QuotaEntry {
  api: "data" | "analytics";
  method: string;
  units: number;
  purpose: "insight" | "discover";
}

export interface LedgerContext {
  purpose: QuotaPurpose;
  publishActionId: string | null;
}

export interface DailyUsage {
  day: string;
  /** Units per bucket: shared (10,000/day), upload (videos.insert calls), search (search.list calls), analytics. */
  buckets: Record<ApiCall["bucket"], number>;
  requests: number;
}

export class QuotaLedger {
  readonly #db: SqlDb;
  readonly #als = new AsyncLocalStorage<LedgerContext>();
  readonly #now: () => number;

  constructor(db: SqlDb, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** Runs fn with every API request inside it booked to this purpose and action. */
  within<T>(ctx: LedgerContext, fn: () => Promise<T>): Promise<T> {
    return this.#als.run(ctx, fn);
  }

  /** The context the caller is running in, if any. */
  current(): LedgerContext | undefined {
    return this.#als.getStore();
  }

  record(entry: QuotaEntry, at: Date): void {
    const now = at.getTime();
    run(this.#db, "INSERT INTO quota_ledger (id, day, api, method, units, purpose, publish_action_id, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
      newId("ql", now), pacificDay(now), entry.api, entry.method, entry.units, entry.purpose, isoNow(now));
  }

  unitsOn(day: string, filter?: { method?: string; purpose?: QuotaPurpose }): number {
    return rows<{ units: number; method: string; purpose: QuotaPurpose }>(this.#db,
      "SELECT units, method, purpose FROM quota_ledger WHERE day = ?", day)
      .filter((r) => (!filter?.method || r.method === filter.method) && (!filter?.purpose || r.purpose === filter.purpose))
      .reduce((sum, r) => sum + r.units, 0);
  }

  /** The CallMeter handed to the YouTube implementation. */
  readonly meter = (call: ApiCall): void => {
    const ctx = this.#als.getStore();
    if (!ctx) throw new Error(`YouTube request ${call.method} outside a quota ledger context`);
    this.recordCall(call, ctx);
  };

  /** Also used for app-wide accounting of requests whose action lives in an isolated journal. */
  recordCall(call: ApiCall, ctx: LedgerContext): void {
    const now = this.#now();
    run(
      this.#db,
      "INSERT INTO quota_ledger (id, day, api, method, units, purpose, publish_action_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      newId("ql", now),
      pacificDay(now),
      call.api,
      call.method,
      call.units,
      ctx.purpose,
      ctx.publishActionId,
      isoNow(now),
    );
  }

  daily(day: string = pacificDay(this.#now())): DailyUsage {
    const buckets: DailyUsage["buckets"] = { shared: 0, upload: 0, search: 0, analytics: 0 };
    let requests = 0;
    for (const r of rows<{ api: string; method: string; units: number }>(this.#db, "SELECT api, method, units FROM quota_ledger WHERE day = ?", day)) {
      requests++;
      buckets[bucketOf(r.api, r.method)] += r.units;
    }
    return { day, buckets, requests };
  }
}

function bucketOf(api: string, method: string): ApiCall["bucket"] {
  if (api === "analytics") return "analytics";
  if (method.startsWith("videos.insert")) return "upload";
  if (method === "search.list") return "search";
  return "shared";
}
