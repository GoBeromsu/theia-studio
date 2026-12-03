import type { ApprovalToken, BundleDigestInput, ConfirmationToken } from "@studio/contracts";
import { describe, expect, it } from "vitest";
import * as publishingIndex from "../src/index.ts";
import { ApprovalConflictError, ConfirmationError, PublishGuardError, type Logger } from "../src/index.ts";
import { deletesOrReplacesVideo } from "../src/guard.ts";
import { blocker, makeHarness, seedCard, seedReady, sha, VIDEO, writeBundle } from "./harness.ts";

const forged = { videoId: VIDEO, approvalId: "appr_01JCZ0000000000000000000AB", action: "set_privacy", digest: sha("0") } as unknown as ApprovalToken;

async function approve(h: ReturnType<typeof makeHarness>) {
  const digest = await h.pub.guard.currentDigest(VIDEO);
  return (await h.pub.guard.recordApproval(VIDEO, digest)).approval;
}

describe("AC8: no public switch, studio action or delete without approval", () => {
  it("setPrivacy(public) without approval is rejected with zero YouTube requests and no publish_actions row", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    const port = h.pub.port(VIDEO, "publish");

    await expect(port.requireApproved(VIDEO, "set_privacy")).rejects.toMatchObject({ code: "approval_missing" });
    await expect(port.write.setPrivacy(yt, "public", forged)).rejects.toBeInstanceOf(PublishGuardError);
    await expect(port.write.setPrivacy(yt, "unlisted", undefined as unknown as ApprovalToken)).rejects.toBeInstanceOf(PublishGuardError);
    await expect(port.write.deleteVideo(yt, { kind: "delete_reupload" } as unknown as ConfirmationToken)).rejects.toBeInstanceOf(PublishGuardError);

    expect(h.api.log).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM publish_actions").get()).toEqual({ n: 0 });
    expect(h.api.videos.get(yt)?.status?.privacyStatus).toBe("private");
  });

  it("after approval the token opens setPrivacy, recorded pending -> done with readback", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    await approve(h);
    const port = h.pub.port(VIDEO, "publish");
    const token = await port.requireApproved(VIDEO, "set_privacy");
    await port.write.setPrivacy(yt, "public", token);
    const act = h.db.prepare("SELECT status, readback_json, approval_id FROM publish_actions WHERE kind = 'set_privacy'").get() as Record<string, string>;
    expect(act.status).toBe("done");
    expect(JSON.parse(act.readback_json ?? "null")).toEqual({ privacyStatus: "public" });
    expect(act.approval_id).toBe(token.approvalId);
    expect(h.events.filter((e) => e.type === "publish.action").map((e) => (e as { status: string }).status)).toEqual(["pending", "done"]);
  });

  it("a token for another video, or a cast object, never passes", async () => {
    const h = makeHarness();
    seedReady(h);
    await approve(h);
    const token = await h.pub.guard.requireApproved(VIDEO, "set_privacy");
    await expect(h.pub.guard.verifyApproval(token, "vid_01JCZ0000000000000000000ZZ")).rejects.toBeInstanceOf(PublishGuardError);
    await expect(h.pub.guard.verifyApproval({ ...token } as ApprovalToken, VIDEO)).rejects.toBeInstanceOf(PublishGuardError);
  });

  it("an open privacy blocker or a machine_check blocker blocks requireApproved", async () => {
    const h = makeHarness();
    seedReady(h);
    await approve(h);
    seedCard(h, "review", "done", [blocker("review", "machine_check", "machine.loudness", "proxy", sha("e"))]);
    await expect(h.pub.guard.requireApproved(VIDEO, "set_privacy")).rejects.toMatchObject({ code: "blocked" });
  });
});

describe("AC9: any digest field change after approval revokes it (C6 field list)", () => {
  const changes: [string, (d: BundleDigestInput) => void][] = [
    ["final video sha256", (d) => void (d.final_video_sha256 = sha("8"))],
    ["title", (d) => void (d.title = "다른 제목")],
    ["description", (d) => void (d.description = "다른 설명")],
    ["tags", (d) => void d.tags.push("c")],
    ["thumbnail A", (d) => void (d.thumbnails.a = sha("6"))],
    ["thumbnail B", (d) => void (d.thumbnails.b = null)],
    ["thumbnail C", (d) => void (d.thumbnails.c = sha("7"))],
    ["translated thumbnails", (d) => void (d.translated_thumbnails[0] = { language: "en", sha256: sha("6") })],
    ["localizations", (d) => void (d.localizations[0] = { language: "en", title: "Other", description: "Desc" })],
    ["caption tracks", (d) => void d.caption_tracks.push({ language: "en", name: "English", sha256: sha("6") })],
    ["shorts file", (d) => void (d.shorts[0] = { file_sha256: sha("6"), title: "쇼츠", description: "", tags: [] })],
    ["shorts meta", (d) => void (d.shorts[0] = { file_sha256: sha("5"), title: "쇼츠 2", description: "", tags: [] })],
    ["studio plan end screen", (d) => void d.studio_plan.end_screen.push({ kind: "best_for_viewer", target: null })],
    ["studio plan pinned comment", (d) => void (d.studio_plan.pinned_comment = "다른 댓글")],
    ["studio plan related video", (d) => void (d.studio_plan.related_video = null)],
  ];

  it.each(changes)("%s", async (_name, change) => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    await approve(h);
    const token = await h.pub.guard.requireApproved(VIDEO, "set_privacy");
    const content = h.content.current;
    if (!content) throw new Error("no content");
    change(content.digestInput);
    content.finalVideo.sha256 = content.digestInput.final_video_sha256;
    writeBundle(h);

    await expect(h.pub.guard.requireApproved(VIDEO, "set_privacy")).rejects.toMatchObject({ code: "digest_mismatch" });
    // The token issued before the change is dead too, before any request.
    await expect(h.pub.port(VIDEO, "publish").write.setPrivacy(yt, "public", token)).rejects.toMatchObject({ code: "digest_mismatch" });
    expect(h.api.log).toEqual([]);
    const bundle = await h.pub.bundles.bundle(VIDEO);
    expect(bundle.approval?.valid).toBe(false);
    expect(bundle.gate).toBe("ready");
  });

  it("restoring the content makes the earlier approval valid again (C5 declined delete_reupload)", async () => {
    const h = makeHarness();
    seedReady(h);
    await approve(h);
    const content = h.content.current;
    if (!content) throw new Error("no content");
    const before = content.digestInput.title;
    content.digestInput.title = "바뀜";
    writeBundle(h);
    await expect(h.pub.guard.requireApproved(VIDEO, "set_privacy")).rejects.toMatchObject({ code: "digest_mismatch" });
    content.digestInput.title = before;
    writeBundle(h);
    await expect(h.pub.guard.requireApproved(VIDEO, "set_privacy")).resolves.toMatchObject({ videoId: VIDEO });
  });
});

describe("IC3 mode (STUDIO_IC3=1): no approval, no public switch, no post-approval action, whatever the approval state", () => {
  const capture = () => {
    const lines: { message: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = { info: () => {}, warn: (message, fields) => void lines.push({ message, fields }), error: () => {} };
    return { lines, log };
  };

  it("refuses approval, requireApproved and every write that needs a token, even with a valid approval and token, with zero requests", async () => {
    const h = makeHarness();
    seedReady(h);
    const yt = h.api.addVideo({});
    // An approval and a token issued before IC3 mode: the strongest state a caller could be in.
    await approve(h);
    const token = await h.pub.guard.requireApproved(VIDEO, "set_privacy");
    const commentToken = await h.pub.guard.requireApproved(VIDEO, "insert_comment");

    const { lines, log } = capture();
    const pub = h.restart({ ic3: true, log });
    expect(pub.guard.ic3).toBe(true);
    const port = pub.port(VIDEO, "publish");
    const digest = await pub.guard.currentDigest(VIDEO);

    await expect(pub.guard.recordApproval(VIDEO, digest)).rejects.toBeInstanceOf(ApprovalConflictError);
    await expect(pub.guard.recordApproval(VIDEO, digest)).rejects.toMatchObject({ reason: "locked" });
    for (const action of ["set_privacy", "insert_comment", "studio_pin_comment", "studio_end_screen", "studio_related_video", "studio_test_compare"] as const) {
      await expect(port.requireApproved(VIDEO, action)).rejects.toMatchObject({ code: "blocked", message: expect.stringContaining("IC3 mode") });
    }
    await expect(port.write.setPrivacy(yt, "public", token)).rejects.toBeInstanceOf(PublishGuardError);
    await expect(port.write.setPrivacy(yt, "unlisted", token)).rejects.toBeInstanceOf(PublishGuardError);
    await expect(port.write.insertComment(yt, "pinned", commentToken)).rejects.toBeInstanceOf(PublishGuardError);
    await expect(pub.guard.verifyApproval(token, VIDEO)).rejects.toMatchObject({ code: "blocked" });

    expect(h.api.log).toEqual([]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM publish_actions").get()).toEqual({ n: 0 });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 1 });
    expect(h.api.videos.get(yt)?.status?.privacyStatus).toBe("private");
    // Every refusal is logged with the video and what was refused.
    expect(lines.length).toBe(2 + 6 + 3 + 1);
    expect(lines.every((l) => l.message === "ic3 refusal" && l.fields?.video_id === VIDEO)).toBe(true);
    expect(lines.map((l) => l.fields?.refused)).toContain("approval");
    expect(lines.map((l) => l.fields?.refused)).toContain("approved action set_privacy");
  });

  it("refuses approval on a fresh video too, so no approval row is ever written", async () => {
    const { lines, log } = capture();
    const h = makeHarness({ ic3: true, log });
    seedReady(h);
    const digest = await h.pub.guard.currentDigest(VIDEO);
    await expect(h.pub.guard.recordApproval(VIDEO, digest)).rejects.toMatchObject({ reason: "locked" });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    expect(lines.map((l) => l.fields?.refused)).toEqual(["approval"]);
  });

  it("turns on from the process environment STUDIO_IC3=1 even when the option is not passed", async () => {
    const before = process.env.STUDIO_IC3;
    process.env.STUDIO_IC3 = "1";
    try {
      const h = makeHarness();
      seedReady(h);
      expect(h.pub.guard.ic3).toBe(true);
      await expect(h.pub.guard.requireApproved(VIDEO, "set_privacy")).rejects.toMatchObject({ code: "blocked" });
    } finally {
      if (before === undefined) delete process.env.STUDIO_IC3;
      else process.env.STUDIO_IC3 = before;
    }
  });

  it("refuses accepting a confirmation that deletes or replaces a video, logs it, and issues no token; declining and auto_dub_change still work", async () => {
    const { lines, log } = capture();
    const h = makeHarness({ ic3: true, log });
    const yt = h.api.addVideo({});
    const port = h.pub.port(VIDEO, "upload");
    const detail = { summary: "captions changed", long_video: true, shorts: [] };
    const id = await port.requestConfirmation(VIDEO, "delete_reupload", detail, { orderId: "ord_01JCZ0000000000000000000AF" });
    expect(() => h.pub.guard.resolveConfirmation(id, "accepted")).toThrow(ConfirmationError);
    expect(() => h.pub.guard.resolveConfirmation(id, "accepted")).toThrow(expect.objectContaining({ code: "ic3_refused" }));
    expect(h.pub.guard.getConfirmation(id).status).toBe("pending");
    expect(h.events.filter((e) => e.type === "confirmation.resolved")).toEqual([]);
    expect(lines.map((l) => l.fields?.refused)).toEqual([`accepting confirmation ${id} (delete_reupload)`, `accepting confirmation ${id} (delete_reupload)`]);
    expect(lines.every((l) => l.message === "ic3 refusal" && l.fields?.video_id === VIDEO)).toBe(true);
    // Declining is allowed: it keeps the video.
    expect(h.pub.guard.resolveConfirmation(id, "declined").status).toBe("declined");
    // A row accepted before IC3 mode yields no token in IC3 mode, so deleteVideo cannot run.
    const plain = makeHarness();
    const pid = await plain.pub.port(VIDEO, "upload").requestConfirmation(VIDEO, "delete_reupload", detail, { orderId: "ord_01JCZ0000000000000000000AG" });
    plain.pub.guard.resolveConfirmation(pid, "accepted");
    await expect(plain.restart({ ic3: true, log }).guard.awaitConfirmation(pid)).rejects.toMatchObject({ code: "blocked" });
    // A kind that neither deletes nor replaces is still accepted.
    const dub = await port.requestConfirmation(VIDEO, "auto_dub_change", detail);
    expect(h.pub.guard.resolveConfirmation(dub, "accepted").status).toBe("accepted");
    expect(h.api.log).toEqual([]);
    expect(h.api.videos.has(yt)).toBe(true);
    expect(["delete_reupload", "delete_video", "replace_video", "reupload"].every(deletesOrReplacesVideo)).toBe(true);
    expect(deletesOrReplacesVideo("auto_dub_change")).toBe(false);
  });

  it("is off by default: the normal approval path still works", async () => {
    const h = makeHarness();
    seedReady(h);
    expect(h.pub.guard.ic3).toBe(false);
    await approve(h);
    await expect(h.pub.guard.requireApproved(VIDEO, "set_privacy")).resolves.toMatchObject({ videoId: VIDEO });
  });
});

describe("tokens and confirmations", () => {
  it("the package exports no token constructor", () => {
    const names = Object.keys(publishingIndex);
    expect(names.filter((n) => /token|issue/i.test(n))).toEqual([]);
  });

  it("deleteVideo works only with an accepted delete_reupload confirmation of the same video", async () => {
    const h = makeHarness();
    const yt = h.api.addVideo({});
    const port = h.pub.port(VIDEO, "upload");
    const resolved: [string, string][] = [];
    port.onConfirmationResolved((id, r) => resolved.push([id, r]));

    const orderId = "ord_01JCZ0000000000000000000AD";
    const declinedId = await port.requestConfirmation(VIDEO, "delete_reupload", { summary: "captions changed", long_video: true, shorts: [] }, { orderId });
    const waiting = port.awaitConfirmation(declinedId);
    h.pub.guard.resolveConfirmation(declinedId, "declined");
    await expect(waiting).resolves.toBe("declined");

    const id = await port.requestConfirmation(VIDEO, "delete_reupload", { summary: "captions changed", long_video: true, shorts: [] }, { orderId });
    const pending = port.awaitConfirmation(id);
    h.pub.guard.resolveConfirmation(id, "accepted");
    const token = await pending;
    if (token === "declined") throw new Error("declined");
    expect(() => h.pub.guard.resolveConfirmation(id, "declined")).toThrow(/already accepted/);

    const dub = await port.requestConfirmation(VIDEO, "auto_dub_change", { summary: "dub", long_video: true, shorts: [] });
    h.pub.guard.resolveConfirmation(dub, "accepted");
    const dubToken = await port.awaitConfirmation(dub);
    if (dubToken === "declined") throw new Error("declined");
    await expect(port.write.deleteVideo(yt, dubToken)).rejects.toBeInstanceOf(PublishGuardError);
    expect(h.api.log).toEqual([]);

    await port.write.deleteVideo(yt, token);
    expect(h.api.videos.has(yt)).toBe(false);
    expect(resolved).toEqual([
      [declinedId, "declined"],
      [id, "accepted"],
      [dub, "accepted"],
    ]);
    expect(h.events.filter((e) => e.type.startsWith("confirmation.")).map((e) => e.type)).toEqual([
      "confirmation.created",
      "confirmation.resolved",
      "confirmation.created",
      "confirmation.resolved",
      "confirmation.created",
      "confirmation.resolved",
    ]);
    // After a restart the resolved row still answers awaitConfirmation.
    const again = await h.restart().guard.awaitConfirmation(id);
    expect(again).not.toBe("declined");
  });

  it("a delete_reupload confirmation always carries its order id; one without it is refused and writes no row", async () => {
    const h = makeHarness();
    const port = h.pub.port(VIDEO, null);
    const detail = { summary: "captions changed", long_video: true, shorts: [] };
    await expect(port.requestConfirmation(VIDEO, "delete_reupload", detail)).rejects.toThrow(/order id/);
    await expect(port.requestConfirmation(VIDEO, "delete_reupload", detail, {})).rejects.toThrow(/order id/);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM confirmations").get()).toEqual({ n: 0 });
    expect(h.events.filter((e) => e.type === "confirmation.created")).toEqual([]);
    const id = await port.requestConfirmation(VIDEO, "delete_reupload", detail, { orderId: "ord_01JCZ0000000000000000000AE" });
    expect(h.pub.guard.getConfirmation(id).order_id).toBe("ord_01JCZ0000000000000000000AE");
  });
});
