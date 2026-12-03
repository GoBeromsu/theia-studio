import type { CardName, CardState } from "@studio/contracts";
import { getCard } from "../src/store.ts";
import type { TestKit } from "../src/testing/index.ts";

export async function waitFor(what: string, fn: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const stateOf = (kit: TestKit, videoId: string, card: CardName): CardState => getCard(kit.db, videoId, card)!.state;

export async function waitState(kit: TestKit, videoId: string, card: CardName, state: CardState, timeoutMs?: number): Promise<void> {
  await waitFor(`${card} ${state} (now ${stateOf(kit, videoId, card)})`, () => stateOf(kit, videoId, card) === state, timeoutMs);
}

/** Waits for the engine to settle: no run in flight and no scheduling pass pending. */
export async function settle(kit: TestKit): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await kit.engine.whenIdle();
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Creates a video and drives it to awaiting_approval (draft gate confirmed by the owner). */
export async function toAwaitingApproval(kit: TestKit): Promise<string> {
  const v = await kit.engine.createVideo(kit.order());
  await waitState(kit, v.id, "review", "done");
  kit.engine.draftGateAction(v.id, { action: "confirm" });
  await waitFor("awaiting_approval", async () => (await kit.engine.videoView(v.id)).status === "awaiting_approval");
  await settle(kit);
  return v.id;
}
