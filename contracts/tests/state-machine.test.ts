import { describe, expect, it } from "vitest";
import type { StateMachine } from "../src/index.ts";
import { readJson } from "./helpers.ts";

const sm = readJson<StateMachine>("state-machine.json");
const bundle = readJson<{ $defs: Record<string, { enum?: string[] }> }>("gen/bundle.schema.json");

describe("C5 state machine", () => {
  it("declares exactly the CardState enum", () => {
    expect(sm.states.map((s) => s.name).sort()).toEqual([...bundle.$defs.CardState!.enum!].sort());
  });

  it("reaches every state from the initial state", () => {
    const seen = new Set<string>([sm.initial]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const t of sm.transitions) {
        if (t.from.some((f) => seen.has(f)) && !seen.has(t.to)) {
          seen.add(t.to);
          grew = true;
        }
      }
    }
    expect([...seen].sort()).toEqual(sm.states.map((s) => s.name).sort());
  });

  it("limits held to upload, listing and shorts", () => {
    const held = sm.states.find((s) => s.name === "held");
    expect(held?.only_cards).toEqual(["upload", "listing", "shorts"]);
    for (const t of sm.transitions.filter((t) => t.to === "held" || t.from.includes("held") && t.to === "ready")) {
      expect(t.only_cards).toEqual(["upload", "listing", "shorts"]);
    }
  });

  it("caps attempts at 3 and does not count rate-limit waits or held", () => {
    expect(sm.limits.max_attempts).toBe(3);
    const newAttempt = sm.transitions.filter((t) => t.attempt === "new");
    expect(newAttempt).toHaveLength(1);
    expect(newAttempt[0]).toMatchObject({ from: ["ready"], to: "running" });
    const resume = sm.transitions.find((t) => t.from.includes("rate_limited") && t.to === "running");
    expect(resume?.attempt).toBe("same");
    const retry = sm.transitions.find((t) => t.from.includes("failed") && t.to === "ready");
    const exhausted = sm.transitions.find((t) => t.from.includes("failed") && t.to === "needs_owner");
    expect(retry?.guard).toContain("attempt < 3");
    expect(exhausted?.guard).toContain("attempt = 3");
    expect(sm.limits.rate_limit_wait_cap_ms).toBe(6 * 60 * 60 * 1000);
  });

  it("leaves needs_owner for exactly one more attempt once the owner decided yes on every blocker (change 021)", () => {
    const toReady = sm.transitions.filter((t) => t.from.includes("needs_owner") && t.to === "ready");
    expect(toReady.map((t) => t.trigger).sort()).toEqual(["owner_decided", "owner_retry"]);
    const decided = toReady.find((t) => t.trigger === "owner_decided")!;
    expect(decided).toMatchObject({ from: ["needs_owner"], attempt: "last" });
    expect(decided.guard).toContain("decision no keeps the card in needs_owner");
  });

  it("leaves needs_owner for one more attempt when the owner asks and nothing is left to answer (change 022)", () => {
    const retry = sm.transitions.find((t) => t.trigger === "owner_retry")!;
    expect(retry).toMatchObject({ from: ["needs_owner"], to: "ready", attempt: "last" });
    expect(retry.guard).toContain("no open blocker");
  });

  it("stale comes only from done (input change or re-order) or a re-ordered needs_owner card", () => {
    const toStale = sm.transitions.filter((t) => t.to === "stale");
    expect(toStale.map((t) => t.trigger).sort()).toEqual(["input_changed", "reordered"]);
    expect(toStale.every((t) => t.attempt === "reset")).toBe(true);
  });

  it("restores the last done attempt when delete_reupload is declined", () => {
    const restore = sm.transitions.find((t) => t.trigger === "reorder_discarded");
    expect(restore?.to).toBe("done");
    expect(restore?.from).toEqual(expect.arrayContaining(["stale", "held", "ready"]));
  });
});
