// GET /events (C7): one SSE stream of every SseEvent (event name = type, id = seq), optionally filtered by
// ?video_id=. Last-Event-ID replays buffered events after that seq. Events are validated by the EventHub.
import type { FastifyInstance } from "fastify";
import type { SseEvent } from "@studio/contracts";
import type { EventHub } from "@studio/engine";

const HEARTBEAT_MS = 15_000;

export function formatSse(e: SseEvent): string {
  return `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
}

export function registerSse(app: FastifyInstance, events: EventHub): void {
  app.get<{ Querystring: { video_id?: string } }>("/events", (req, reply) => {
    const videoId = req.query.video_id;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");
    const lastHeader = req.headers["last-event-id"];
    const last = Number(Array.isArray(lastHeader) ? lastHeader[0] : lastHeader);
    if (Number.isFinite(last)) for (const e of events.since(last, videoId)) res.write(formatSse(e));
    const off = events.subscribe((e) => {
      if (videoId === undefined || e.video_id === videoId) res.write(formatSse(e));
    });
    const beat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
    beat.unref();
    const close = () => {
      clearInterval(beat);
      off();
    };
    req.raw.on("close", close);
    res.on("error", close);
  });
}
