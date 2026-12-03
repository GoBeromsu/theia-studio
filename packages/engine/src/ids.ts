// Row ids: `<prefix>_` + ULID (C4 header, common.schema.json EntityId/VideoId). Monotonic within one process so
// ordering by id breaks timestamp ties.
import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

let lastTime = -1;
let lastRandom: number[] = [];

function encodeTime(time: number): string {
  let out = "";
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[time % 32]! + out;
    time = Math.floor(time / 32);
  }
  return out;
}

function freshRandom(): number[] {
  const bytes = randomBytes(16);
  return Array.from(bytes, (b) => b % 32);
}

function increment(random: number[]): number[] {
  const next = [...random];
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i]! < 31) {
      next[i]! += 1;
      return next;
    }
    next[i] = 0;
  }
  throw new Error("ulid random overflow within one millisecond");
}

export function ulid(now: number = Date.now()): string {
  if (now <= lastTime) {
    lastRandom = increment(lastRandom);
  } else {
    lastTime = now;
    lastRandom = freshRandom();
  }
  return encodeTime(lastTime) + lastRandom.map((n) => ALPHABET[n]).join("");
}

export type IdPrefix = "vid" | "ord" | "card" | "att" | "sel" | "oe" | "cand" | "od" | "run";

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${ulid()}`;
}
