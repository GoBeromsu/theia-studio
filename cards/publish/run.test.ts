import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ApprovalToken, CardWorkerRequest, PublishingPort, YtListingFile } from "@studio/contracts";
import { canonicalJson, sha256Hex } from "@studio/contracts/canonical";
import type { StudioTask } from "@studio/youtube";
import { readOutput } from "@studio/workers-fake/testkit";
import runner, { type YtPublishedFile } from "./run.ts";
import type { StudioDriver as CardStudio, StudioResult as CardStudioResult } from "@studio/youtube";
import { checks, context, expectCardImports, expectEnvelope, failing, tempDirs } from "../upload/suite.ts";

const tmp = tempDirs();
type Harness = Awaited<ReturnType<typeof context>>;

/** A scripted StudioDriver: records tasks, answers per kind. */
function scriptedStudio(answer: (task: StudioTask) => Partial<CardStudioResult> = () => ({})) {
  const runs: { task: StudioTask; approval: ApprovalToken; worker: unknown }[] = [];
  const attach = (h: Harness) => {
    const port = h.ctx.publishing!;
    h.ctx.publishing = {
      ...port,
      studio(worker: (req: CardWorkerRequest) => unknown): CardStudio {
        return {
          async run(task, approval) {
            runs.push({ task, approval, worker });
            const readback = task.kind === "pin_comment" ? { text: task.text, pinned: true, comment_id: "cm_1" } : { ok: task.kind };
            return { status: "done", actions: 1, revertedVideoIds: [], readback, blockedUrls: [], ...answer(task) };
          },
        };
      },
    } as PublishingPort;
  };
  return { runs, attach };
}

async function approved(opts: { plan?: Partial<YtListingFile["digest_input"]["studio_plan"]> } = {}): Promise<Harness> {
  const h = await context({ card: "publish", dataDir: tmp(), approved: true });
  if (opts.plan) {
    const input = h.ctx.inputs["yt.listing"]!;
    const listing = JSON.parse(readFileSync(input.path, "utf8")) as YtListingFile;
    listing.digest_input.studio_plan = { ...listing.digest_input.studio_plan, ...opts.plan };
    const bytes = canonicalJson(listing);
    writeFileSync(input.path, bytes);
    h.ctx.inputs["yt.listing"] = { path: input.path, sha256: sha256Hex(bytes) };
  }
  return h;
}

const listingOf = (h: Harness) => JSON.parse(readFileSync(h.ctx.inputs["yt.listing"]!.path, "utf8")) as YtListingFile;
const allIds = (h: Harness) => [listingOf(h).youtube_video_id, ...(JSON.parse(readFileSync(h.ctx.inputs["yt.shorts_ids"]!.path, "utf8")) as { shorts: { youtube_video_id: string }[] }).shorts.map((s) => s.youtube_video_id)];
const privacies = (h: Harness) => allIds(h).map((id) => h.publishing!.youtube.video(id)?.privacyStatus);

describe("publish (WS5b)", () => {
  it("AC10a: runs the approved Studio steps while private, then sets the long video and the shorts public, each read back", async () => {
    const h = await approved({ plan: { end_screen: [{ kind: "subscribe", target: null }], related_video: "fkRELATED01" } });
    const studio = scriptedStudio();
    studio.attach(h);
    const seen: string[][] = [];
    const origRun = studio.runs.push.bind(studio.runs);
    studio.runs.push = (...items) => (seen.push(privacies(h).map(String)), origRun(...items));
    const out = await runner.run(h.ctx);
    expectEnvelope(h.ctx.dataDir, out);
    const file = readOutput<YtPublishedFile>(h.ctx.dataDir, out, "yt.published");
    const [longId, ...shortIds] = allIds(h);
    const shortLinks = shortIds.map(() => "related_video");
    expect(shortIds.length).toBeGreaterThan(0);
    expect(studio.runs.map((r) => r.task.kind)).toEqual(["end_screen", "related_video", ...shortLinks, "test_compare", "pin_comment"]);
    expect(studio.runs.map((r) => r.approval.action)).toEqual(["studio_end_screen", "studio_related_video", ...shortIds.map(() => "studio_related_video"), "studio_test_compare", "studio_pin_comment"]);
    // The plan's related video on the long video, then every short linked to the long video.
    expect(studio.runs.filter((r) => r.task.kind === "related_video").map((r) => r.task)).toEqual([
      { kind: "related_video", videoId: longId, relatedVideoId: "fkRELATED01" },
      ...shortIds.map((id) => ({ kind: "related_video", videoId: id, relatedVideoId: longId })),
    ]);
    expect(studio.runs[2 + shortIds.length]!.task).toMatchObject({ kind: "test_compare", files: listingOf(h).thumbnails.map((t) => expect.stringContaining(t.path)) });
    expect(studio.runs.every((r) => r.worker === h.ctx.callWorker)).toBe(true);
    // Every Studio step ran while every video was still private.
    expect(seen.every((p) => p.every((x) => x === "private"))).toBe(true);
    expect(privacies(h).every((p) => p === "public")).toBe(true);
    expect(file.video.privacy).toBe("public");
    expect(file.shorts.every((s) => s.privacy === "public")).toBe(true);
    expect(file.studio.map((s) => `${s.kind}:${s.status}`)).toEqual(["end_screen:done", "related_video:done", ...shortLinks.map((k) => `${k}:done`), "test_compare:done", "pin_comment:done"]);
    expect(file.studio.every((s) => s.readback !== null)).toBe(true);
    expect(file.pinned_comment).toMatchObject({ text: listingOf(h).digest_input.studio_plan.pinned_comment, pinned: true });
    expect(file.stopped).toBeNull();
    expect(h.publishing!.writes.map((w) => w.method)).toEqual(["insertComment", ...allIds(h).map(() => "setPrivacy")]);
    expect(failing(await checks(runner, h, out), true)).toEqual(["publish.pinned_comment"].filter(() => !file.pinned_comment.present));
  });

  it("without an approval nothing is written", async () => {
    const h = await context({ card: "publish", dataDir: tmp(), approved: false });
    const studio = scriptedStudio();
    studio.attach(h);
    await expect(runner.run(h.ctx)).rejects.toThrow(/no approval/);
    expect(h.publishing!.writes).toEqual([]);
    expect(studio.runs).toEqual([]);
  });

  it("a Studio step handed to the owner stops before anything goes public; the owner text is in the failing check", async () => {
    const h = await approved({ plan: { end_screen: [{ kind: "subscribe", target: null }] } });
    const studio = scriptedStudio((t) => (t.kind === "end_screen" ? { status: "handed_to_owner", readback: null, instructions: "Open https://studio.youtube.com/video/x/edit, open \"End screen\"" } : {}));
    studio.attach(h);
    const out = await runner.run(h.ctx);
    const file = readOutput<YtPublishedFile>(h.ctx.dataDir, out, "yt.published");
    expect(studio.runs.map((r) => r.task.kind)).toEqual(["end_screen"]);
    expect(h.publishing!.writes.map((w) => w.method)).toEqual(["insertComment"]);
    expect(privacies(h).every((p) => p === "private")).toBe(true);
    expect(file.stopped).toMatch(/^Studio end_screen handed_to_owner; every video stays private\. Open https:\/\/studio/);
    const rows = await checks(runner, h, out);
    expect(failing(rows)).toEqual(expect.arrayContaining(["publish.completed", "publish.video_public", "publish.studio.end_screen"]));
    expect(rows.find((r) => r.id === "publish.left_private")?.pass).toBe(true);
  });

  it("a failure while setting the shorts public sets the long video back to private", async () => {
    const h = await approved();
    scriptedStudio().attach(h);
    const port = h.ctx.publishing!;
    const short = allIds(h)[1]!;
    const setPrivacy = port.write.setPrivacy;
    h.ctx.publishing = { ...port, write: { ...port.write, setPrivacy: async (id, status, token) => {
      if (id === short && status === "public") throw new Error("quotaExceeded");
      return setPrivacy(id, status, token);
    } } } as PublishingPort;
    const out = await runner.run(h.ctx);
    const file = readOutput<YtPublishedFile>(h.ctx.dataDir, out, "yt.published");
    expect(file.stopped).toMatch(/setting .* public failed \(quotaExceeded\); 1 video\(s\) set back to private/);
    expect(privacies(h).every((p) => p === "private")).toBe(true);
    expect(failing(await checks(runner, h, out))).toEqual(expect.arrayContaining(["publish.completed"]));
  });

  it("with no StudioDriver wired the Studio steps become owner tasks and only the Data API steps run", async () => {
    const h = await approved();
    const out = await runner.run(h.ctx);
    const file = readOutput<YtPublishedFile>(h.ctx.dataDir, out, "yt.published");
    expect(file.studio.map((s) => `${s.kind}:${s.status}`)).toEqual(["end_screen:owner", ...allIds(h).slice(1).map(() => "related_video:owner"), "test_compare:owner", "pin_comment:owner"]);
    expect(file.studio.find((s) => s.kind === "pin_comment")!.instructions).toMatch(/No StudioDriver is wired\. In https:\/\/studio\.youtube\.com\/video\/.+\/comments pin your comment/);
    expect(privacies(h).every((p) => p === "public")).toBe(true);
    const rows = await checks(runner, h, out);
    expect(failing(rows, true)).toEqual([]);
    expect(file.pinned_comment).toMatchObject({ present: true, pinned: null });
    const requests = h.publishing!.youtube.requests;
    const inserted = requests.findIndex((r) => r.endpoint === "commentThreads.insert");
    expect(requests[inserted]).toMatchObject({ units: 50 });
    expect(inserted).toBeLessThan(requests.findIndex((r) => r.endpoint === "videos.update"));
    expect(requests.slice(inserted + 1).some((r) => r.endpoint === "commentThreads.list")).toBe(true);
    expect(rows.find((r) => r.id === "publish.pinned_comment")).toMatchObject({ pass: true, severity: "minor", detail: "comment present, pin not confirmed by Studio" });
    expect(rows.some((r) => r.id.startsWith("publish.studio."))).toBe(false);
    expect(h.publishing!.youtube.requests.some((r) => r.endpoint.startsWith("studio"))).toBe(false);
  });

  it("imports only contracts, @studio/youtube types and the WS5b kit", () => {
    expectCardImports(import.meta.url);
  });
});
