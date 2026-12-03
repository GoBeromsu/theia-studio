// C1 canonical serialization and the digests built on it (input digest C1, hard blocker id C1, bundle digest C6).
// Node-only entry (`@studio/contracts/canonical`) because it uses node:crypto.
import { createHash } from "node:crypto";
import type { BundleDigestInput, CardName, HardBlockerScope, Sha256 } from "../gen/ts/index.ts";

/** Non-integer numbers are rounded to this many decimals. Times are integer ms and must already be integers. */
export const CANONICAL_DECIMALS = 3;

function normalize(value: unknown, path: string): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return value.replace(/\r\n?/g, "\n");
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number at ${path}`);
    if (Number.isInteger(value)) return value;
    const rounded = Number(value.toFixed(CANONICAL_DECIMALS));
    return Object.is(rounded, -0) ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map((v, i) => normalize(v, `${path}/${i}`));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = normalize(v, `${path}/${key}`);
    }
    return out;
  }
  throw new TypeError(`canonicalJson: unsupported ${typeof value} at ${path}`);
}

/** Sorted keys, rounded decimals, LF line endings, 2-space indent, trailing newline. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value, ""), null, 2) + "\n";
}

export function sha256Hex(data: string | Uint8Array): Sha256 {
  return createHash("sha256").update(data).digest("hex");
}

/** C1: hard_blockers[].id = hb_ + sha256(card, scope, rule, target.sha256). */
export function hardBlockerId(card: CardName, scope: HardBlockerScope, rule: string, targetSha256: Sha256): string {
  return `hb_${sha256Hex(canonicalJson([card, scope, rule, targetSha256]))}`;
}

/**
 * C1 input digest: sha256 over the received roles' sha256, received selection slot values and received order
 * setting values (exactly what C11 inputs lists for the card). One slot change changes only the digests of
 * cards that receive that slot.
 */
export function inputDigest(parts: {
  roles: Record<string, Sha256>;
  selections: Record<string, string | null>;
  settings: Record<string, unknown>;
}): Sha256 {
  return sha256Hex(canonicalJson(parts));
}

/** C6 bundle digest. */
export function bundleDigest(input: BundleDigestInput): Sha256 {
  return sha256Hex(canonicalJson(input));
}
