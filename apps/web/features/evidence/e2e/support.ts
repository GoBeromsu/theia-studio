// Helpers for the WS6b screen e2e specs: fake-server control, the write-request log, the role-file media route
// and a guard that the app reaches nothing but the local web and fake servers.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { CardBoard, CardName, SelectionList, VideoId } from "@studio/contracts";
import { FAKE_API_PORT } from "../../../e2e/ports.ts";

export const FAKE = `http://127.0.0.1:${process.env.STUDIO_FEATURE_FAKE_PORT ?? FAKE_API_PORT}`;
/** World video V0: every production card done, captions/motion candidates, cut edit targets rm_1..9 and seg_1..8. */
export const VIDEO_ID = "vid_01JW0B00000000000000000000" as VideoId;
const ROLES_DIR = join(import.meta.dirname, "../../../../../contracts/fixtures/roles");

export async function resetFake(): Promise<void> {
  const res = await fetch(`${FAKE}/__fake/reset`, { method: "POST" });
  expect(res.ok).toBe(true);
}

export async function fakeGet<T>(path: string): Promise<T> {
  const res = await fetch(`${FAKE}${path}`);
  expect(res.ok, `${path}: ${res.status}`).toBe(true);
  return (await res.json()) as T;
}

export interface LoggedRequest {
  method: string;
  path: string;
  body: unknown;
}

/** Every write request the fake has received since the last reset (GETs are not logged). */
export const writeRequests = () => fakeGet<LoggedRequest[]>("/__fake/requests");

export const selections = async (videoId: string = VIDEO_ID) => (await fakeGet<SelectionList>(`/videos/${videoId}/selections`)).selections;

/** Selections in slot order, for comparing the fake state before and after a write. */
export const bySlot = <T extends { slot: string }>(rows: readonly T[]): T[] => [...rows].sort((a, b) => a.slot.localeCompare(b.slot));

export async function cardId(card: CardName, videoId: string = VIDEO_ID): Promise<string> {
  const board = await fakeGet<CardBoard>(`/videos/${videoId}/cards`);
  return board.cards.find((c) => c.card === card)!.id;
}

export async function readRoleJson<T>(rel: string): Promise<T> {
  return JSON.parse(await readFile(join(ROLES_DIR, rel), "utf8")) as T;
}

/** Fails the test if the page requests anything outside the local web server (no YouTube, no Google, no CDN). */
export function guardLocalOnly(page: Page): () => string[] {
  const outside: string[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.protocol === "data:" || url.protocol === "blob:") return;
    if (url.hostname !== "127.0.0.1") outside.push(req.url());
  });
  return () => outside;
}

/** Open a screen and wait until the app's SSE stream is connected, so emitted events are not missed. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByTestId("sse-status")).toHaveText("live");
}
