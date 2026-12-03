// SSE events WS5a raises (C7): blocker.decided, confirmation.created, confirmation.resolved, publish.action.
// The stream itself (GET /events, seq numbering, replay) belongs to WS1; WS5a hands events to the sink WS1 provides.
import type { SseEvent } from "@studio/contracts";

type WithoutSeq<T> = T extends unknown ? Omit<T, "seq"> : never;

/** An SSE event before WS1 assigns its server-wide seq. */
export type EventInput = WithoutSeq<SseEvent>;

export interface EventSink {
  emit(event: EventInput): void;
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
