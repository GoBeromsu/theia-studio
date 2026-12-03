// C7 SSE event hub. Every event (the WS1 types and the ones relayed for publishing and insight) gets the common
// header {type, video_id, at, seq} and is validated against contracts/schemas/events before it is delivered.
import type { SseEvent } from "@studio/contracts";
import { check } from "./schemas.ts";

type Distribute<T> = T extends unknown ? Omit<T, "seq" | "at"> & { at?: string } : never;
/** An event without the server-assigned header fields. */
export type EventInput = Distribute<SseEvent>;

export type Listener = (event: SseEvent) => void;

export class InvalidEvent extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEvent";
  }
}

export class EventHub {
  /** Server-wide monotonic: starts at the boot wall clock (ms) so ids keep growing across restarts. */
  private seq: number;
  private readonly buffer: SseEvent[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly bufferSize: number;
  private readonly now: () => number;

  constructor(opts: { bufferSize?: number; now?: () => number } = {}) {
    this.bufferSize = opts.bufferSize ?? 5000;
    this.now = opts.now ?? Date.now;
    this.seq = this.now();
  }

  publish(input: EventInput): SseEvent {
    const event = { ...input, at: input.at ?? new Date(this.now()).toISOString(), seq: ++this.seq } as SseEvent;
    const problem = check("SseEvent", event);
    if (problem) throw new InvalidEvent(`invalid ${input.type} event: ${problem}`);
    this.buffer.push(event);
    if (this.buffer.length > this.bufferSize) this.buffer.shift();
    for (const l of this.listeners) l(event);
    return event;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Buffered events after a Last-Event-ID, optionally for one video. */
  since(seq: number, videoId?: string): SseEvent[] {
    return this.buffer.filter((e) => e.seq > seq && (videoId === undefined || e.video_id === videoId));
  }
}
