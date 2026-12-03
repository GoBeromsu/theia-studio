// One EventSource on GET /events (C7) for the whole app. Screens subscribe with useSseEvent; the event history of
// this browser session is kept so screens mounted later can still see what arrived (e.g. confirmation.created).
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { SseEvent, SseEventType } from "@studio/contracts";
import { API_BASE } from "./api.ts";

export const SSE_EVENT_TYPES: readonly SseEventType[] = [
  "card.state",
  "card.log",
  "attempt.usage",
  "gate.state",
  "draft.timer",
  "confirmation.created",
  "confirmation.resolved",
  "blocker.created",
  "blocker.decided",
  "publish.action",
  "insight.job",
  "budget.alarm",
];

const HISTORY_LIMIT = 1000;

export type SseStatus = "connecting" | "live" | "reconnecting";
type Listener = (event: SseEvent) => void;

export class SseHub {
  private listeners = new Set<Listener>();
  private watchers = new Set<() => void>();
  history: readonly SseEvent[] = [];

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  watch = (watcher: () => void): (() => void) => {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  };

  getHistory = (): readonly SseEvent[] => this.history;

  dispatch(event: SseEvent): void {
    this.history = [...this.history.slice(-(HISTORY_LIMIT - 1)), event];
    for (const listener of this.listeners) listener(event);
    for (const watcher of this.watchers) watcher();
  }
}

const HubContext = createContext<SseHub | null>(null);
const StatusContext = createContext<SseStatus>("connecting");

export function SseProvider({ children }: { children: ReactNode }) {
  const [hub] = useState(() => new SseHub());
  const [status, setStatus] = useState<SseStatus>("connecting");

  useEffect(() => {
    const source = new EventSource(`${API_BASE}/events`);
    source.onopen = () => setStatus("live");
    source.onerror = () => setStatus("reconnecting");
    const onMessage = (msg: MessageEvent<string>) => hub.dispatch(JSON.parse(msg.data) as SseEvent);
    for (const type of SSE_EVENT_TYPES) source.addEventListener(type, onMessage);
    return () => source.close();
  }, [hub]);

  return (
    <HubContext.Provider value={hub}>
      <StatusContext.Provider value={status}>{children}</StatusContext.Provider>
    </HubContext.Provider>
  );
}

function useHub(): SseHub {
  const hub = useContext(HubContext);
  if (!hub) throw new Error("SseProvider is missing");
  return hub;
}

export function useSseStatus(): SseStatus {
  return useContext(StatusContext);
}

/** Calls `handler` for every SSE event that arrives while the component is mounted. */
export function useSseEvent(handler: Listener): void {
  const hub = useHub();
  const ref = useRef(handler);
  useLayoutEffect(() => {
    ref.current = handler;
  });
  useEffect(() => hub.subscribe((event) => ref.current(event)), [hub]);
}

/** Every SSE event received in this browser session, oldest first. */
export function useSseHistory(): readonly SseEvent[] {
  const hub = useHub();
  return useSyncExternalStore(hub.watch, hub.getHistory);
}
