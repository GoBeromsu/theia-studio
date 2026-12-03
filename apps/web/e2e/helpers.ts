import { expect, type Page, type Request } from "@playwright/test";
import type { SseEvent } from "@studio/contracts";
import { FAKE_API_PORT } from "./ports.ts";

const FAKE = `http://127.0.0.1:${FAKE_API_PORT}`;
type EventInput = SseEvent extends infer E ? E extends unknown ? Omit<E, "seq" | "at"> & { at?: string } : never : never;

export async function resetFake(): Promise<void> {
  const res = await fetch(`${FAKE}/__fake/reset`, { method: "POST" });
  expect(res.ok).toBe(true);
}

/** Replay one SSE event through the fake (seq and at are filled in; the fake validates it against the schema). */
export async function emit(event: EventInput): Promise<void> {
  const res = await fetch(`${FAKE}/__fake/emit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...event, at: event.at ?? new Date().toISOString() }),
  });
  expect(res.ok, await res.clone().text()).toBe(true);
}

export interface LoggedRequest {
  method: string;
  path: string;
  body: unknown;
}

export async function writeRequests(): Promise<LoggedRequest[]> {
  return (await (await fetch(`${FAKE}/__fake/requests`)).json()) as LoggedRequest[];
}

/** Open a screen and wait until the app's SSE stream is connected, so replayed events are not missed. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByTestId("sse-status")).toHaveText("live");
}

/** Replace the browser Notification API with a recorder (permission granted) before the app loads. */
export async function recordNotifications(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const sent: { title: string; body: string | undefined; tag: string | undefined }[] = [];
    class RecordingNotification {
      static permission = "granted";
      static requestPermission = () => Promise.resolve("granted");
      constructor(title: string, options?: NotificationOptions) {
        sent.push({ title, body: options?.body, tag: options?.tag });
      }
    }
    Object.defineProperty(window, "Notification", { value: RecordingNotification, configurable: true });
    Object.defineProperty(window, "__notifications", { value: sent });
  });
}

export async function notifications(page: Page): Promise<{ title: string; body: string | undefined; tag: string | undefined }[]> {
  return page.evaluate(() => (window as unknown as { __notifications: { title: string; body: string | undefined; tag: string | undefined }[] }).__notifications);
}

export function isApi(method: string, path: string | RegExp) {
  return (req: Request) => {
    if (req.method() !== method) return false;
    const p = new URL(req.url()).pathname;
    return typeof path === "string" ? p === `/api${path}` : path.test(p);
  };
}
