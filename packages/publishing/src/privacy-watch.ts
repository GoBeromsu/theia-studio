// privacy_watch (C4, 4.5 rule 7): every 15 minutes read the privacyStatus of every video the app uploaded. A video
// that is not private without an approved set_privacy for it is reverted with YouTubeWrite.revertToPrivate (no
// token, private direction only) and an alarm is raised. Each observation is a privacy_watch row.
import type { PrivacyStatus, VideoId, YouTubeRead } from "@studio/contracts";
import { isoNow, newId, rows, run, type SqlDb } from "./db.ts";
import type { Logger } from "./events.ts";
import type { QuotaLedger } from "./ledger.ts";
import type { Writer } from "./writes.ts";

export const PRIVACY_WATCH_INTERVAL_MS = 15 * 60 * 1000;

export interface PrivacyAlarm {
  youtubeVideoId: string;
  videoId: VideoId;
  observed: PrivacyStatus;
  action: "reverted" | "alarm";
  detail: string;
}

export interface PrivacyObservation {
  youtubeVideoId: string;
  videoId: VideoId;
  observed: PrivacyStatus;
  approvedPublic: boolean;
  action: "none" | "reverted" | "alarm";
}

export class PrivacyWatch {
  readonly #db: SqlDb;
  readonly #read: YouTubeRead;
  readonly #writer: Writer;
  readonly #ledger: QuotaLedger;
  readonly #log: Logger;
  readonly #onAlarm: (a: PrivacyAlarm) => void;
  readonly #now: () => number;

  constructor(opts: { db: SqlDb; read: YouTubeRead; writer: Writer; ledger: QuotaLedger; log: Logger; onAlarm: (a: PrivacyAlarm) => void; now?: () => number }) {
    this.#db = opts.db;
    this.#read = opts.read;
    this.#writer = opts.writer;
    this.#ledger = opts.ledger;
    this.#log = opts.log;
    this.#onAlarm = opts.onAlarm;
    this.#now = opts.now ?? Date.now;
  }

  /** Videos the app uploaded and has not deleted. */
  watched(): { youtubeVideoId: string; videoId: VideoId }[] {
    return rows<{ youtube_video_id: string; video_id: VideoId }>(
      this.#db,
      `SELECT DISTINCT target_youtube_id AS youtube_video_id, video_id FROM publish_actions
       WHERE kind = 'insert_video' AND status = 'done' AND target_youtube_id IS NOT NULL
         AND target_youtube_id NOT IN (SELECT target_youtube_id FROM publish_actions WHERE kind = 'delete_video' AND status = 'done' AND target_youtube_id IS NOT NULL)`,
    ).map((r) => ({ youtubeVideoId: r.youtube_video_id, videoId: r.video_id }));
  }

  /** The latest approved set_privacy for the video moved it to `observed`. */
  #approved(youtubeVideoId: string, observed: PrivacyStatus): boolean {
    const latest = rows<{ request_json: string }>(
      this.#db,
      `SELECT request_json FROM publish_actions WHERE kind IN ('set_privacy', 'revert_to_private') AND status = 'done' AND target_youtube_id = ?
       ORDER BY finished_at DESC, rowid DESC LIMIT 1`,
      youtubeVideoId,
    )[0];
    if (!latest) return false;
    const status = (JSON.parse(latest.request_json) as { status?: PrivacyStatus }).status;
    return status === observed && status !== "private";
  }

  async checkOnce(): Promise<PrivacyObservation[]> {
    const watched = this.watched();
    if (watched.length === 0) return [];
    const byYt = new Map(watched.map((w) => [w.youtubeVideoId, w.videoId]));
    const videos = await this.#ledger.within({ purpose: "privacy_watch", publishActionId: null }, () => this.#read.getVideos([...byYt.keys()]));
    const out: PrivacyObservation[] = [];
    for (const v of videos) {
      const videoId = byYt.get(v.id);
      if (!videoId) continue;
      const observed = v.privacyStatus;
      const approvedPublic = observed !== "private" && this.#approved(v.id, observed);
      let action: PrivacyObservation["action"] = "none";
      if (observed !== "private" && !approvedPublic) {
        try {
          await this.#writer.revertToPrivate(videoId, v.id, "privacy_watch: not private without approval");
          action = "reverted";
          this.#onAlarm({ youtubeVideoId: v.id, videoId, observed, action, detail: `${v.id} was ${observed} without approval and was reverted to private` });
        } catch (err) {
          action = "alarm";
          const detail = `${v.id} is ${observed} without approval and could not be reverted: ${err instanceof Error ? err.message : String(err)}`;
          this.#log.error("privacy_watch revert failed", { youtubeVideoId: v.id, videoId, observed });
          this.#onAlarm({ youtubeVideoId: v.id, videoId, observed, action, detail });
        }
      }
      run(
        this.#db,
        "INSERT INTO privacy_watch (id, youtube_video_id, video_id, observed_status, approved_public, action, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        newId("pw", this.#now()),
        v.id,
        videoId,
        observed,
        approvedPublic ? 1 : 0,
        action,
        isoNow(this.#now()),
      );
      out.push({ youtubeVideoId: v.id, videoId, observed, approvedPublic, action });
    }
    return out;
  }

  /** Starts the 15-minute loop; returns a stop function. The timer does not keep the process alive. */
  start(intervalMs: number = PRIVACY_WATCH_INTERVAL_MS): () => void {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await this.checkOnce();
      } catch (err) {
        this.#log.error("privacy_watch check failed", { detail: err instanceof Error ? err.message : String(err) });
      } finally {
        running = false;
      }
    };
    const timer = setInterval(() => void tick(), intervalMs);
    timer.unref?.();
    void tick();
    return () => clearInterval(timer);
  }
}
