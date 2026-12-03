// C5 card state machine. Every state change goes through assertTransition, which only accepts a (from, to,
// trigger) triple listed in contracts/state-machine.json (and its only_cards restriction).
import machineJson from "@studio/contracts/state-machine.json" with { type: "json" };
import type { CardName, CardState } from "@studio/contracts";

export type Trigger =
  | "inputs_ready"
  | "scheduled"
  | "run_finished"
  | "run_error"
  | "rate_limited"
  | "rate_limit_elapsed"
  | "rate_limit_cap"
  | "verified"
  | "verification_failed"
  | "retry"
  | "attempts_exhausted"
  | "owner_decided"
  | "owner_retry"
  | "input_changed"
  | "reordered"
  | "hold"
  | "release"
  | "reorder_discarded"
  | "restart_recovery";

export interface TransitionSpec {
  from: CardState[];
  to: CardState;
  trigger: Trigger;
  guard: string;
  attempt: "none" | "new" | "same" | "reset" | "last";
  only_cards?: CardName[];
}

interface StateMachine {
  initial: CardState;
  transitions: TransitionSpec[];
  limits: { max_attempts: number; rate_limit_wait_cap_ms: number; concurrency_per_video: number; exclusive_per_machine: string[] };
}

export const STATE_MACHINE = machineJson as unknown as StateMachine;
export const TRANSITIONS: readonly TransitionSpec[] = STATE_MACHINE.transitions;
export const MAX_ATTEMPTS = STATE_MACHINE.limits.max_attempts;
export const EXCLUSIVE_PER_MACHINE: readonly string[] = STATE_MACHINE.limits.exclusive_per_machine;

export class IllegalTransition extends Error {
  constructor(card: CardName, from: CardState, to: CardState, trigger: Trigger) {
    super(`illegal C5 transition for ${card}: ${from} -> ${to} (${trigger})`);
    this.name = "IllegalTransition";
  }
}

export function findTransition(card: CardName, from: CardState, to: CardState, trigger: Trigger): TransitionSpec | undefined {
  return TRANSITIONS.find(
    (t) => t.trigger === trigger && t.to === to && t.from.includes(from) && (!t.only_cards || t.only_cards.includes(card)),
  );
}

export function assertTransition(card: CardName, from: CardState, to: CardState, trigger: Trigger): TransitionSpec {
  const t = findTransition(card, from, to, trigger);
  if (!t) throw new IllegalTransition(card, from, to, trigger);
  return t;
}

/** Stable key of one transition row, used by the coverage test. */
export const transitionKey = (from: CardState, to: CardState, trigger: Trigger): string => `${from}->${to}:${trigger}`;
