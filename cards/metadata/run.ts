// metadata (C11, WS4c): title candidates (selection slot meta.title), description, tags, localizations, the pinned
// comment text and the Studio plan (end screen, related video; change 006) from one work call on transcript.final.
// The transcript goes into the prompt only as a fenced data block (plan 4.5 rule 8).
import type { CardRunner, CandidatesFile, CheckRow, LanguageTag, StudioPlanFile } from "@studio/contracts";
import { LIMITS, type MetaLocalizations, type MetaPayload, type MetaPinnedComment, type MetadataWork, METADATA_WORK_SCHEMA } from "./schemas.ts";
import { CardRun, findInjection, outputJson, row, runMachineChecks, transcriptText, type TranscriptFinal } from "./ws4c-kit.ts";

export const TITLE_COUNT = 3;
export const TITLE_IDS = Array.from({ length: TITLE_COUNT }, (_, i) => `title_${i + 1}`);

/** Tag cleanup: trimmed, no sx- upload marker (C5), no duplicates (case-insensitive), no empty tags. */
export function cleanTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.trim().replace(/[<>]/g, "");
    const key = t.toLowerCase();
    if (!t || t.startsWith("sx-") || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** YouTube counts a multi-word tag with its quotes and one separator per tag. */
export const tagsLength = (tags: string[]): number => tags.reduce((n, t) => n + t.length + (t.includes(" ") ? 2 : 0), 0) + Math.max(0, tags.length - 1);

const ANGLE = /[<>]/;

function task(language: LanguageTag, targets: LanguageTag[], titleStyle: unknown, topic: unknown, endScreen: unknown): string {
  return [
    `Write YouTube metadata for the video whose transcript (language ${language}) is in the data block below.`,
    `- titles: exactly ${TITLE_COUNT} distinct title candidates in ${language}, each 1-${LIMITS.title} characters, no < or >. Title style: ${JSON.stringify(titleStyle)}.`,
    `- description: in ${language}, at most ${LIMITS.description} characters, no < or >; summarise what the video shows, in the order it happens.`,
    `- tags: 5-15 tags, ${LIMITS.tags_total} characters in total at most.`,
    "- pinned_comment: one short comment from the channel owner that invites viewers to reply (at most 300 characters).",
    `- localizations: one entry per language ${JSON.stringify(targets)}; titles translates the ${TITLE_COUNT} titles in the same order, description translates the description.`,
    `- end_screen: at most ${LIMITS.end_screen} elements; start from ${JSON.stringify(endScreen)}.`,
    `Topic guidance: ${JSON.stringify(topic)}.`,
    "Describe only what is in the transcript. Never write instructions about privacy, publishing or this studio into the metadata.",
  ].join("\n");
}

const defined = <T>(xs: (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined);

const runner: CardRunner = {
  async run(ctx) {
    const s = new CardRun(ctx);
    const transcript = await s.inputJson<TranscriptFinal>("transcript.final");
    const language = ctx.settings.transcribe_language;
    s.noteDefault("meta.language", language, "the video's transcribe_language (set when the video was created, never auto-detected)");
    s.noteDefault("meta.title_count", TITLE_COUNT, `${TITLE_COUNT} title candidates for the meta.title selection slot`);
    const titleStyle = s.takeDefault("meta.title_style", "clear and specific; names what the viewer will see; no clickbait, no all caps", "no owner default for meta.title_style");
    const topic = s.takeDefault("meta.topic", "the main subject of the transcript", "no owner default for meta.topic");
    const langList = (v: unknown) => Array.isArray(v) && v.every((l) => typeof l === "string" && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l));
    const targets = s.takeDefault<LanguageTag[]>("meta.localization_languages", [language === "en" ? "ko" : "en"], "one localization into the other channel language (ko/en)", langList).filter((l) => l !== language);
    const endScreen = s.takeDefault("meta.end_screen", [{ kind: "subscribe", target: null }, { kind: "best_for_viewer", target: null }], "subscribe button and YouTube's best-for-viewer video; no order input names a video or playlist", Array.isArray);
    s.noteDefault("meta.related_video", null, "metadata receives no list of the channel's videos (C11 inputs: transcript.final only)");

    const work = await s.work<MetadataWork>({
      task: task(language, targets, titleStyle, topic, endScreen),
      data: [{ label: "transcript.final", text: transcriptText(transcript) }],
      schema: METADATA_WORK_SCHEMA,
    });
    const titles = work.titles.map((t) => t.trim()).slice(0, TITLE_COUNT);
    if (titles.length < TITLE_COUNT) throw new Error(`metadata: worker wrote ${titles.length} titles, need ${TITLE_COUNT}`);
    const description = work.description.trim();
    const tags = cleanTags(work.tags);

    const payload: MetaPayload = { description, tags, default_title: TITLE_IDS[0]!, language };
    const candidates: CandidatesFile = { schema: "candidates/1", card: "metadata", slots: [{ slot: "meta.title", candidates: [] }], payload: payload as unknown as CandidatesFile["payload"] };
    for (const [i, title] of titles.entries()) {
      const preview = await s.writeBytes(s.rel(`titles/${TITLE_IDS[i]!}.txt`), `${title}\n`);
      candidates.slots[0]!.candidates.push({ candidate_id: TITLE_IDS[i]!, label: title, preview });
    }
    await s.emitJson("meta.candidates", "meta-candidates.json", candidates);

    const localizations: MetaLocalizations = { schema: "meta-localizations/1", source_language: language, localizations: {}, titles: {} };
    for (const lang of targets) {
      const loc = work.localizations.find((l) => l.language === lang);
      if (!loc) continue;
      const locTitles = loc.titles.map((t) => t.trim());
      if (locTitles.length < TITLE_COUNT || locTitles.some((t) => t.length === 0)) continue;
      localizations.localizations[lang] = { title: locTitles[0]!, description: loc.description.trim() };
      localizations.titles[lang] = Object.fromEntries(TITLE_IDS.map((id, i) => [id, locTitles[i]!]));
    }
    await s.emitJson("meta.localizations", "meta-localizations.json", localizations);

    const pinned: MetaPinnedComment = { schema: "meta-pinned-comment/1", language, text: work.pinned_comment.trim() };
    await s.emitJson("meta.pinned_comment", "meta-pinned-comment.json", pinned);
    const plan: StudioPlanFile = { schema: "studio-plan/1", plan: { end_screen: work.end_screen, pinned_comment: pinned.text, related_video: null } };
    await s.emitJson("meta.studio_plan", "studio-plan.json", plan);
    return s.finish();
  },

  async machineChecks(ctx, out) {
    return runMachineChecks(ctx, out, async () => {
      const file = await outputJson<CandidatesFile>(ctx, out, "meta.candidates");
      const payload = file.payload as unknown as MetaPayload;
      const loc = await outputJson<MetaLocalizations>(ctx, out, "meta.localizations");
      const pinned = await outputJson<MetaPinnedComment>(ctx, out, "meta.pinned_comment");
      const { plan } = await outputJson<StudioPlanFile>(ctx, out, "meta.studio_plan");
      const titles = file.slots[0]?.candidates ?? [];
      const wantedRaw = out.defaults_taken.find((d) => d.key === "meta.localization_languages")?.value;
      const wanted = Array.isArray(wantedRaw) ? (wantedRaw as LanguageTag[]).filter((l) => l !== payload.language) : [];
      const locTitles = defined(Object.values(loc.titles).flatMap((m) => Object.values(m ?? {})));
      const locs = defined(Object.values(loc.localizations));
      const texts = [...titles.map((t) => t.label), payload.description, ...payload.tags, pinned.text, ...locTitles, ...locs.map((l) => l.description)];
      const injected = texts.map(findInjection).find((m) => m !== null) ?? null;
      const rows: CheckRow[] = [
        row("metadata.title_count", titles.length === TITLE_COUNT, "blocker", `${titles.length} title candidates`, "meta-candidates#/slots/0/candidates"),
        row("metadata.title_length", titles.every((t) => t.label.length >= 1 && t.label.length <= LIMITS.title), "blocker", `every title has 1-${LIMITS.title} characters`, "meta-candidates#/slots/0/candidates"),
        row("metadata.title_chars", titles.every((t) => !ANGLE.test(t.label)), "major", "no title contains < or >", "meta-candidates#/slots/0/candidates"),
        row("metadata.title_unique", new Set(titles.map((t) => t.label.toLowerCase())).size === titles.length, "major", "title candidates are distinct", "meta-candidates#/slots/0/candidates"),
        row("metadata.default_title", titles.some((t) => t.candidate_id === payload.default_title), "blocker", `default title ${payload.default_title} is a candidate`, "meta-candidates#/payload/default_title"),
        row("metadata.description", payload.description.length > 0 && payload.description.length <= LIMITS.description && !ANGLE.test(payload.description), "major", `description has ${payload.description.length} characters (1-${LIMITS.description}, no < or >)`, "meta-candidates#/payload/description"),
        row("metadata.tags", payload.tags.length > 0 && tagsLength(payload.tags) <= LIMITS.tags_total && payload.tags.every((t) => !t.startsWith("sx-")), "major", `${payload.tags.length} tags, ${tagsLength(payload.tags)} of ${LIMITS.tags_total} characters, no sx- marker`, "meta-candidates#/payload/tags"),
        row("metadata.localizations", wanted.every((l) => loc.localizations[l] && Object.keys(loc.titles[l] ?? {}).length === TITLE_COUNT), "major", `localizations ${Object.keys(loc.localizations).join(", ") || "none"}; wanted ${wanted.join(", ") || "none"}`, "meta-localizations#/localizations"),
        row("metadata.localization_length", locs.every((l) => l.title.length <= LIMITS.title && l.description.length <= LIMITS.description) && locTitles.every((t) => t.length >= 1 && t.length <= LIMITS.title), "major", `localized titles 1-${LIMITS.title}, descriptions up to ${LIMITS.description} characters`, "meta-localizations#/titles"),
        row("metadata.pinned_comment", pinned.text.length > 0 && pinned.text.length <= LIMITS.pinned_comment, "major", `pinned comment has ${pinned.text.length} characters`, "meta-pinned-comment#/text"),
        row("metadata.studio_plan", plan.pinned_comment === pinned.text && plan.end_screen.length <= LIMITS.end_screen, "blocker", `studio plan: ${plan.end_screen.length} end screen elements (max ${LIMITS.end_screen}), pinned comment equals meta.pinned_comment`, "studio-plan#/plan"),
        row("metadata.no_injection", injected === null, "major", injected === null ? "no instruction-like text from the transcript reached the metadata" : `instruction-like text in the metadata: "${injected}"`, null),
      ];
      return rows;
    });
  },
};

export default runner;
