import { describe, expect, it } from "vitest";
import { bundleDigest, canonicalJson, hardBlockerId, inputDigest, sha256Hex } from "../src/canonical.ts";
import type { BundleDigestInput } from "../src/index.ts";
import { makeAjv, readJson, validatorFor } from "./helpers.ts";

describe("C1 canonical serialization", () => {
  it("sorts keys at every depth and ends with one LF", () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe(canonicalJson({ a: { c: null, d: [{ y: 2, z: 1 }] }, b: 1 }));
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}\n');
  });

  it("rounds non-integers to 3 decimals, keeps integers, normalizes CRLF and drops undefined", () => {
    expect(JSON.parse(canonicalJson({ lufs: -14.123456, ms: 1200, neg0: -0.0001 }))).toEqual({ lufs: -14.123, ms: 1200, neg0: 0 });
    expect(canonicalJson({ t: "a\r\nb\rc" })).toBe(canonicalJson({ t: "a\nb\nc" }));
    expect(canonicalJson({ a: undefined, b: 1 })).toBe(canonicalJson({ b: 1 }));
  });

  it("rejects non-finite numbers", () => {
    expect(() => canonicalJson({ x: Number.NaN })).toThrow(/non-finite/);
  });
});

describe("digests", () => {
  const target = "c".repeat(64);

  it("hard blocker id is stable across attempts and matches the schema pattern", () => {
    const a = hardBlockerId("review", "privacy", "privacy.face", target);
    expect(a).toBe(hardBlockerId("review", "privacy", "privacy.face", target));
    expect(a).toMatch(/^hb_[0-9a-f]{64}$/);
    expect(a).not.toBe(hardBlockerId("review", "privacy", "privacy.face", "d".repeat(64)));
  });

  it("input digest changes only with the received slots", () => {
    const base = { roles: { "edl.base": "a".repeat(64) }, selections: { "captions.style": "cs_bold" }, settings: {} };
    const same = { roles: { "edl.base": "a".repeat(64) }, selections: { "captions.style": "cs_bold" }, settings: {} };
    expect(inputDigest(base)).toBe(inputDigest(same));
    expect(inputDigest(base)).not.toBe(inputDigest({ ...base, selections: { "captions.style": "cs_box" } }));
    expect(inputDigest(base)).toBe(sha256Hex(canonicalJson(base)));
  });

  it("bundle digest changes when any covered field changes (C6)", () => {
    const input = readJson<BundleDigestInput>("examples/BundleDigestInput/valid.json");
    const v = validatorFor(makeAjv(), "BundleDigestInput");
    expect(v(input)).toBe(true);
    const d = bundleDigest(input);
    expect(bundleDigest({ ...input, tags: [...input.tags, "new"] })).not.toBe(d);
    expect(bundleDigest({ ...input, studio_plan: { ...input.studio_plan, pinned_comment: "다른 문구" } })).not.toBe(d);
    expect(bundleDigest({ ...input, thumbnails: { ...input.thumbnails, c: "0".repeat(64) } })).not.toBe(d);
    expect(bundleDigest(structuredClone(input))).toBe(d);
  });
});
