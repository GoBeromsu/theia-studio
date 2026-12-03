// WS7b facade: refreshes captions and suggestions, and builds the C7 responses of GET /insight/patterns,
// GET /insight/topic-suggestions and GET /insight/style-suggestions for WS7a's routes module to mount
// (contracts/changes/017-ws7b-insight-suggestions-mount.md). No model call, no YouTube API call: inputs are WS7a's
// tables and yt-dlp automatic captions; titles and captions are data only (R10).
import type { DatabaseSync } from "node:sqlite";
import { relative } from "node:path";
import type { PatternList, StyleSuggestionList, TopicSuggestionList } from "@studio/contracts";
import type { CaptionFetcher } from "../patterns/captions.ts";
import { insightConfig, lastCollectedAt, myVideos, refVideoIds, scoredReferenceVideos } from "../patterns/data.ts";
import { findPatterns } from "../patterns/patterns.ts";
import { readStyles, readTopics, writeStyles, writeTopics, type StoredStyle, type StoredTopic } from "./store.ts";
import { styleCandidates } from "./styles.ts";
import { topicCandidates } from "./topics.ts";

/** Outliers (and own videos) whose captions one refresh fetches at most. */
export const MAX_CAPTION_VIDEOS = 20;

export interface SuggestDeps {
  /** studio.db (C4 migrations 0001+). */
  db: DatabaseSync;
  /** Absolute data root (settings.data_root); captions go to `<root>/insight/captions/`. */
  dataRoot: string;
  /** Fetches missing captions on refresh; without it refresh uses only the captions already stored. */
  captions?: CaptionFetcher;
  now?: () => Date;
}

export interface RefreshResult {
  /** Videos whose captions are stored after this refresh. */
  captioned: number;
  /** Videos without automatic captions ("자막 없음", R7). */
  without_captions: number;
  topics: number;
  styles: number;
}

export class Suggest {
  readonly #deps: SuggestDeps;
  readonly #now: () => Date;

  constructor(deps: SuggestDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  /** Fetches missing captions of the top outliers and the owner's videos, then rewrites both suggestion tables. */
  async refresh(): Promise<RefreshResult> {
    const { db, dataRoot, captions } = this.#deps;
    const scored = scoredReferenceVideos(db);
    const mine = myVideos(db);
    let captioned = 0;
    let without = 0;
    if (captions) {
      const targets = [
        ...scored.filter((v) => v.outlier).slice(0, MAX_CAPTION_VIDEOS).map((v) => ({ id: v.youtube_video_id, channel: v.channel_id })),
        ...mine.slice(0, MAX_CAPTION_VIDEOS).map((v) => ({ id: v.youtube_video_id, channel: "mine" })),
      ];
      for (const t of targets) {
        const files = await captions.ensure(t.id, t.channel);
        if (files) {
          db.prepare("UPDATE ref_videos SET captions_path = ? WHERE youtube_video_id = ?").run(relative(dataRoot, files.full), t.id);
          captioned++;
        } else without++;
      }
    }
    const topics = topicCandidates(scored, mine, insightConfig(db).diagnosis.ctrMin);
    const styles = await styleCandidates(scored, mine, dataRoot);
    const at = this.#now().toISOString();
    writeTopics(db, topics, at);
    writeStyles(db, styles, at);
    return { captioned, without_captions: without, topics: topics.length, styles: styles.length };
  }

  /** GET /insight/patterns (PatternList). Computed from the current tables and stored captions. */
  async patterns(): Promise<PatternList> {
    const { db, dataRoot } = this.#deps;
    const found = await findPatterns(db, dataRoot);
    return {
      generated_at: lastCollectedAt(db),
      patterns: found.map((p) => ({ id: p.id, kind: p.kind, summary: p.summary, evidence: p.evidence, evidence_video_ids: refVideoIds(db, p.evidence.map((e) => e.youtube_video_id)) })),
    };
  }

  /** GET /insight/topic-suggestions (TopicSuggestionList). */
  topicSuggestions(): TopicSuggestionList {
    const { db } = this.#deps;
    return {
      suggestions: readTopics(db).map((t) => ({
        id: t.id,
        topic: t.topic,
        rationale: t.rationale,
        evidence: t.evidence.links,
        ctr: t.evidence.ctr,
        evidence_video_ids: refVideoIds(db, t.evidence.links.map((l) => l.youtube_video_id)),
        created_at: t.created_at,
      })),
    };
  }

  /** GET /insight/style-suggestions (StyleSuggestionList). */
  styleSuggestions(): StyleSuggestionList {
    const { db } = this.#deps;
    return {
      suggestions: readStyles(db).map((s) => ({
        id: s.id,
        kind: s.kind,
        value: s.value,
        rationale: s.rationale,
        evidence: s.evidence.links,
        evidence_video_ids: refVideoIds(db, s.evidence.links.map((l) => l.youtube_video_id)),
        created_at: s.created_at,
      })),
    };
  }

  /** Stored rows with their full evidence links (video, URL, metric, value), for the screens and AC15. */
  topicEvidence(): StoredTopic[] {
    return readTopics(this.#deps.db);
  }

  styleEvidence(): StoredStyle[] {
    return readStyles(this.#deps.db);
  }
}

export function createSuggest(deps: SuggestDeps): Suggest {
  return new Suggest(deps);
}
