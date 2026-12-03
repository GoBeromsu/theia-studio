import { useEffect, useRef, useState } from "react";
import type { SseEvent } from "@studio/contracts";
import { useSseEvent } from "../../src/lib/sse.tsx";
import { applyBlockerEvent, type LiveBlocker } from "./model.ts";

/**
 * Blockers of one video: the latest REST snapshot (`seed`) with the blocker.* SSE events applied on top. Events that
 * arrive while a snapshot is in flight may be missing from it, so every event since the previous snapshot is replayed
 * onto the new one (applying an event the snapshot already reflects gives the same result).
 */
export function useLiveBlockers(videoId: string, seed: readonly LiveBlocker[] | null): readonly LiveBlocker[] {
  const sinceSnapshot = useRef<SseEvent[]>([]);
  const [list, setList] = useState<readonly LiveBlocker[]>([]);

  useEffect(() => {
    if (seed === null) return;
    const replay = sinceSnapshot.current;
    sinceSnapshot.current = [];
    setList(replay.reduce((acc, event) => applyBlockerEvent(acc, videoId, event), seed));
  }, [seed, videoId]);

  useSseEvent((event) => {
    if (event.video_id !== videoId || (event.type !== "blocker.created" && event.type !== "blocker.decided")) return;
    sinceSnapshot.current.push(event);
    setList((current) => applyBlockerEvent(current, videoId, event));
  });

  return list;
}
