// Insight jobs (C7 InsightJob, GET /insight/jobs/:id) and their SSE progress (C7 insight.job). Jobs live in memory:
// C4 has no jobs table and a job is only progress for the screen; the rows it writes are the durable result.
import type { InsightJob, InsightJobKind, SseInsightJob } from "@studio/contracts";
import { iso, newId } from "./util.ts";

/** SSE sink: the server's event bus assigns `seq` (server-wide monotonic) and sends the event. */
export type InsightSse = (event: Omit<SseInsightJob, "seq">) => void;

export interface JobContext {
  progress(fraction: number): void;
}

export class JobRunner {
  readonly #jobs = new Map<string, InsightJob>();
  readonly #running = new Set<Promise<void>>();
  readonly #sse: InsightSse;
  readonly #now: () => Date;

  constructor(sse: InsightSse, now: () => Date) {
    this.#sse = sse;
    this.#now = now;
  }

  get(id: string): InsightJob | null {
    const job = this.#jobs.get(id);
    return job ? { ...job } : null;
  }

  /** Creates a queued job and runs `work` in the background. Returns the job as created. */
  start(kind: InsightJobKind, work: (ctx: JobContext) => Promise<void>): InsightJob {
    const job: InsightJob = { id: newId("job", this.#now()), kind, status: "queued", progress: 0, created_at: iso(this.#now()), finished_at: null, error: null };
    this.#jobs.set(job.id, job);
    this.#emit(job);
    const created = { ...job };
    const run = (async () => {
      await Promise.resolve();
      this.#update(job, { status: "running" });
      try {
        await work({ progress: (fraction) => this.#update(job, { progress: Math.max(0, Math.min(1, fraction)) }) });
        this.#update(job, { status: "done", progress: 1, finished_at: iso(this.#now()) });
      } catch (err) {
        this.#update(job, { status: "failed", finished_at: iso(this.#now()), error: err instanceof Error ? err.message : String(err) });
      }
    })();
    this.#running.add(run);
    void run.finally(() => this.#running.delete(run));
    return created;
  }

  /** Resolves when every started job has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all([...this.#running]);
  }

  #update(job: InsightJob, patch: Partial<InsightJob>): void {
    Object.assign(job, patch);
    this.#emit(job);
  }

  #emit(job: InsightJob): void {
    this.#sse({
      type: "insight.job",
      video_id: null,
      at: iso(this.#now()),
      job_id: job.id,
      kind: job.kind,
      status: job.status,
      ...(job.progress === null ? {} : { progress: job.progress }),
    });
  }
}
