// Steering for the engine test kit: which card fails, blocks, waits or is rate limited. Counters are consumed as
// the fakes run, so a scenario reads like "captions fails LLM verification twice, then passes".
import type { CardName, HardBlockerScope, Role } from "@studio/contracts";

export interface ScriptedBlocker {
  scope: HardBlockerScope;
  rule: string;
  role: Role;
  /** Emit only while this returns true (default: always). */
  when?: () => boolean;
}

export interface FakeScript {
  /** LLM verification answers fail this many more times for the card. */
  verifyFailures: Partial<Record<CardName, number>>;
  /** The verifier answers "pass" with a blocker row (verdict/rows mismatch) this many more times. */
  verdictMismatches: Partial<Record<CardName, number>>;
  /** run() throws this many more times for the card. */
  runErrors: Partial<Record<CardName, number>>;
  /** Machine checks fail this many more times for the card. */
  machineFailures: Partial<Record<CardName, number>>;
  /** Work calls fail this many more times the way a killed CLI does (WorkerError code "timeout": time limit or idle watchdog). */
  workerTimeouts: Partial<Record<CardName, number>>;
  /** Work calls answer with a change-001 rate limit this many more times, resetting after resetsInMs. */
  rateLimits: Partial<Record<CardName, { count: number; resetsInMs: number }>>;
  /** Hard blockers the card reports. */
  blockers: Partial<Record<CardName, ScriptedBlocker[]>>;
  /** run() waits this long (ms) before returning. */
  delayMs: Partial<Record<CardName, number>>;
  /** run() waits for this promise before returning (e.g. to kill the server mid-run). */
  gates: Partial<Record<CardName, Promise<void>>>;
  /** Number of shorts the shorts card uploads. */
  shortsCount: number;
}

export function emptyScript(): FakeScript {
  return { verifyFailures: {}, verdictMismatches: {}, runErrors: {}, machineFailures: {}, workerTimeouts: {}, rateLimits: {}, blockers: {}, delayMs: {}, gates: {}, shortsCount: 2 };
}

/** Decrements a counter and reports whether it was positive. */
export function consume(counters: Partial<Record<CardName, number>>, card: CardName): boolean {
  const n = counters[card] ?? 0;
  if (n <= 0) return false;
  counters[card] = n - 1;
  return true;
}

/** Card name from a worker cwd (<data_root>/workers/<video>/cards/<card>/{work,verify}, files.workerCwd). */
export function cardFromCwd(cwd: string): CardName {
  const m = /\/cards\/([a-z]+)\/(?:work|verify)\/?$/.exec(cwd);
  if (!m) throw new Error(`cannot tell the card from cwd ${cwd}`);
  return m[1] as CardName;
}
