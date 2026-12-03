// wrapup (C11, WS4c): after publish, the report (results, review findings, time and calls per order, blocker
// decisions, lessons), the archive manifest of the video's role files, and the project note (Q4: the vault note).
// The note goes to the data-dir relative path Settings.wrapup_note_path, by default cards/wrapup/project-note.md;
// an absolute or home path is refused. Order history and decisions come from CardContext.history, which the
// engine fills for wrapup; without it the report says history_source "unavailable".
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CardHistory, CardRunner, CheckRow, Role, Sha256 } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { CardRun, isRelPath, outputJson, relInside, row, runMachineChecks } from "../metadata/ws4c-kit.ts";
import type { ReviewVerdict } from "../review/schemas.ts";
import {
  DEFAULT_NOTE_PATH,
  WRAPUP_WORK_SCHEMA,
  type ArchiveManifest,
  type ReportOrder,
  type ReportVerdict,
  type WrapupReport,
  type WrapupWork,
} from "./schemas.ts";

const INPUTS: Role[] = ["yt.published", "review.media_verdict", "review.text_verdict"];

/** The part of yt.published wrapup reads (WS5b owns the format). */
interface Published {
  video?: { youtube_video_id?: string; privacy?: string } | null;
  shorts?: { youtube_video_id?: string; privacy?: string }[];
  pinned_comment?: { present?: boolean } | null;
}

/** Absolute home paths and the data dir itself must never appear in wrapup's files. */
export const HOME_PATH = /(?:^|[\s"'(=:])(?:\/Users\/|\/home\/|~\/|[A-Za-z]:\\Users\\)/;

const summarizeVerdict = (v: ReviewVerdict): ReportVerdict => ({
  verdict: v.verdict,
  failed_rows: v.rows.filter((r) => !r.pass).map((r) => r.id),
  findings: (v.findings ?? []).map((f) => ({ rule: f.rule, scope: f.scope, blocker_id: f.blocker_id })),
});

function orders(history: CardHistory): { list: ReportOrder[]; totals: NonNullable<WrapupReport["totals"]> } {
  const list = history.orders.map((o) => {
    const duration = o.finished_at ? Math.max(0, Date.parse(o.finished_at) - Date.parse(o.started_at)) : null;
    return { ...o, duration_ms: duration };
  });
  return {
    list,
    totals: {
      orders: list.length,
      calls: list.reduce((n, o) => n + o.calls, 0),
      wait_ms: list.reduce((n, o) => n + o.wait_ms, 0),
      duration_ms: list.reduce((n, o) => n + (o.duration_ms ?? 0), 0),
    },
  };
}

const minutes = (ms: number | null) => (ms === null ? "running" : `${Math.round(ms / 6000) / 10} min`);

function noteMarkdown(report: Omit<WrapupReport, "note">): string {
  const yaml = (v: unknown) => JSON.stringify(v);
  const lines = [
    "---",
    `video_id: ${yaml(report.video_id)}`,
    `youtube_video_id: ${yaml(report.published.video?.youtube_video_id ?? null)}`,
    `privacy: ${yaml(report.published.video?.privacy ?? null)}`,
    `review_media: ${report.review.media.verdict}`,
    `review_text: ${report.review.text.verdict}`,
    `orders: ${report.totals?.orders ?? "unknown"}`,
    `worker_calls: ${report.totals?.calls ?? "unknown"}`,
    "---",
    "",
    `# Video ${report.video_id}`,
    "",
    report.summary,
    "",
    "## Published",
    report.published.video ? `- video ${report.published.video.youtube_video_id}: ${report.published.video.privacy}` : "- video: not published",
    ...report.published.shorts.map((s) => `- short ${s.youtube_video_id}: ${s.privacy}`),
    `- pinned comment posted: ${report.published.pinned_comment_posted === null ? "unknown" : report.published.pinned_comment_posted ? "yes" : "no"}`,
    "",
    "## Orders",
    ...(report.orders
      ? report.orders.map((o) => `- ${o.order_id} ${o.kind}${o.card ? ` ${o.card}` : ""}: ${minutes(o.duration_ms)}, ${o.calls} calls, ${o.wait_ms} ms waiting${o.note ? ` (note: ${o.note})` : ""}`)
      : ["- history unavailable (no CardContext.history)"]),
    ...(report.totals ? [`- total: ${report.totals.orders} orders, ${report.totals.calls} calls, ${minutes(report.totals.duration_ms)}`] : []),
    "",
    "## Review",
    `- media: ${report.review.media.verdict}${report.review.media.failed_rows.length ? ` (${report.review.media.failed_rows.join(", ")})` : ""}`,
    `- text: ${report.review.text.verdict}${report.review.text.failed_rows.length ? ` (${report.review.text.failed_rows.join(", ")})` : ""}`,
    ...[...report.review.media.findings, ...report.review.text.findings].map((f) => `- finding ${f.scope} ${f.rule} (${f.blocker_id})`),
    "",
    "## Decisions",
    ...(report.decisions ? (report.decisions.length ? report.decisions.map((d) => `- ${d.created_at} ${d.card} ${d.rule}: ${d.decision}${d.note ? ` (${d.note})` : ""}`) : ["- none"]) : ["- history unavailable"]),
    "",
    "## Lessons",
    ...(report.lessons.length ? report.lessons.map((l) => `- ${l}`) : ["- none"]),
    "",
  ];
  return lines.join("\n");
}

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const published = await s.inputJson<Published>("yt.published");
    const media = await s.inputJson<ReviewVerdict>("review.media_verdict");
    const text = await s.inputJson<ReviewVerdict>("review.text_verdict");
    const history = ctx.history ?? null;

    const configured = ctx.settings.wrapup_note_path;
    if (configured !== null && !isRelPath(configured)) throw new Error(`wrapup: wrapup_note_path must be a data-dir relative path, got ${JSON.stringify(configured)}`);
    const notePath = configured ?? DEFAULT_NOTE_PATH;
    s.noteDefault("wrapup.note_path", notePath, configured ? "settings.wrapup_note_path" : "settings.wrapup_note_path is null (Q4 path not decided yet); a file under this card's output");
    if (!history) s.noteDefault("wrapup.history", null, "the engine passed no CardContext.history; time and calls per order are not reported");

    const ordersOf = history ? orders(history) : null;
    const work = await s.work<WrapupWork>({
      task: "Summarise in 2-4 sentences how this video went from recording to publication, then list up to 5 concrete lessons for the next video (what to keep, what to change). Base them only on the data blocks.",
      data: [
        { label: "yt.published", text: JSON.stringify(published) },
        { label: "review.media_verdict", text: JSON.stringify({ verdict: media.verdict, rows: media.rows, findings: media.findings ?? [] }) },
        { label: "review.text_verdict", text: JSON.stringify({ verdict: text.verdict, rows: text.rows, findings: text.findings ?? [] }) },
        ...(history ? [{ label: "order history", text: JSON.stringify({ orders: ordersOf!.list, totals: ordersOf!.totals, decisions: history.decisions }) }] : []),
      ],
      schema: WRAPUP_WORK_SCHEMA,
    });

    const yt = (v: { youtube_video_id?: string; privacy?: string } | null | undefined) => (v?.youtube_video_id ? { youtube_video_id: v.youtube_video_id, privacy: v.privacy ?? "unknown" } : null);
    const base: Omit<WrapupReport, "note"> = {
      schema: "wrapup-report/1",
      video_id: ctx.videoId,
      published: {
        video: yt(published.video),
        shorts: (published.shorts ?? []).map(yt).filter((x): x is NonNullable<typeof x> => x !== null),
        pinned_comment_posted: typeof published.pinned_comment?.present === "boolean" ? published.pinned_comment.present : null,
      },
      review: { media: summarizeVerdict(media), text: summarizeVerdict(text) },
      history_source: history ? "card_context" : "unavailable",
      orders: ordersOf?.list ?? null,
      totals: ordersOf?.totals ?? null,
      decisions: history?.decisions ?? null,
      summary: work.summary.trim(),
      lessons: work.lessons.map((l) => l.trim()).filter((l) => l.length > 0),
    };
    const note = await s.writeBytes(notePath, noteMarkdown(base));
    const report: WrapupReport = { ...base, note };
    const reportOut = await s.emitJson("report", "report.json", report);

    const entries = new Map<Role, { sha256: Sha256; path: string | null }>();
    for (const v of [media, text]) for (const [role, sha] of Object.entries(v.inputs)) entries.set(role as Role, { sha256: sha as Sha256, path: null });
    for (const role of INPUTS) {
      const input = s.input(role);
      let path: string | null = null;
      try {
        path = relInside(ctx.dataDir, input.path);
      } catch {
        path = null;
      }
      entries.set(role, { sha256: input.sha256, path });
    }
    const archive: ArchiveManifest = {
      schema: "archive/1",
      video_id: ctx.videoId,
      entries: [...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([role, e]) => ({ role, ...e })),
      note,
      report: { path: reportOut.path, sha256: reportOut.sha256 },
    };
    await s.emitJson("archive", "archive.json", archive);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return runMachineChecks(ctx, out, async () => {
      const report = await outputJson<WrapupReport>(ctx, out, "report");
      const archive = await outputJson<ArchiveManifest>(ctx, out, "archive");
      const noteBytes = await readFile(join(ctx.dataDir, report.note.path)).catch(() => null);
      const texts = [JSON.stringify(report), JSON.stringify(archive), noteBytes?.toString("utf8") ?? ""];
      const leaks = texts.some((t) => HOME_PATH.test(t) || t.includes(ctx.dataDir));
      const archived = INPUTS.every((r) => archive.entries.some((e) => e.role === r && e.sha256 === ctx.inputs[r]?.sha256));
      const rows: CheckRow[] = [
        row("wrapup.summary", report.summary.length > 0, "major", "report has a summary", "report#/summary"),
        row("wrapup.note", isRelPath(report.note.path) && noteBytes !== null && sha256Hex(noteBytes) === report.note.sha256 && archive.note.sha256 === report.note.sha256, "blocker", `project note at ${report.note.path}`, "report#/note"),
        row("wrapup.no_home_paths", !leaks, "blocker", leaks ? "an absolute home or data-dir path appears in the report, archive or note" : "report, archive and note hold only relative paths", null),
        row("wrapup.archive", archived && archive.report.sha256 === out.outputs.find((o) => o.role === "report")?.sha256, "blocker", `${archive.entries.length} archived roles, inputs and report pinned by sha256`, "archive#/entries"),
        row("wrapup.history", report.history_source === "card_context", "minor", report.history_source === "card_context" ? `${report.totals?.orders ?? 0} orders, ${report.totals?.calls ?? 0} calls` : "no order history in CardContext (change 014)", "report#/orders"),
      ];
      return rows;
    });
  },
};

export default runner;
