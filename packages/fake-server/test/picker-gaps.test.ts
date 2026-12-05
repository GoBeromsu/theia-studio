import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { rerunSet } from "@studio/contracts";
import { sha256Hex } from "@studio/contracts/canonical";
import { validatorFor } from "@studio/workers-fake";
import { isPlaceholder, placeholderPng, startFakeServer, type FakeServer } from "../src/server.ts";
import { loadWorld, REPO_ROOT } from "../src/world.ts";

import { publicUiFiles } from "../src/ui-files.ts";

const world = loadWorld();
const video = world.videos[0]!.id;
let fake: FakeServer;
beforeAll(async () => { fake = await startFakeServer(); });
afterAll(async () => { await fake.close(); });
beforeEach(() => fake.reset());
const write = (method: string, path: string, body: unknown) => fetch(`${fake.url}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

it("serves real output and candidate files with MIME types and byte ranges, and rejects unknown paths", async () => {
  const paths = new Map([...world.boards[video]!.cards.flatMap((c) => c.outputs.map((o) => [o.path, o.sha256] as const)), ...world.candidates.filter((c) => c.video_id === video).map((c) => [c.preview_path, c.sha256] as const)]);
  const files = await publicUiFiles();
  expect(paths.size).toBeGreaterThan(5);
  for (const [path, digest] of paths) {
    const raw = files.get(path);
    if (!raw) throw new Error(`missing generated file: ${path}`);
    expect(sha256Hex(raw), path).toBe(digest);
    // An image role fixture that is a STUDIO_TOOLS=fixture placeholder is served as a PNG coloured by it.
    const asPng = /\.(png|jpe?g|webp|svg)$/.test(path) && isPlaceholder(raw);
    const bytes = asPng ? placeholderPng(raw) : raw;
    const response = await fetch(`${fake.url}/videos/${video}/files/${path}`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    if (path.endsWith(".json")) expect(response.headers.get("content-type")).toBe("application/json");
    const schema = path.endsWith("edl-base.json") ? "EdlBase" : path.endsWith("edl-overlays.json") ? "EdlOverlays" : path.endsWith("-candidates.json") ? "CandidatesFile" : null;
    if (schema) expect(validatorFor(schema)(JSON.parse(bytes.toString("utf8"))), path).toBe(true);
    if (path.endsWith(".png") || asPng) expect(response.headers.get("content-type")).toBe("image/png");
    if (asPng) expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const ranged = await fetch(`${fake.url}/videos/${video}/files/${path}`, { headers: { range: "bytes=0-3" } });
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer())).toEqual(bytes.subarray(0, 4));
    const invalid = await fetch(`${fake.url}/videos/${video}/files/${path}`, { headers: { range: `bytes=${bytes.length}-` } });
    expect(invalid.status).toBe(416);
  }
  expect((await fetch(`${fake.url}/videos/${video}/files/not-known.json`)).status).toBe(404);
});

it("falls back to sample media only when a known output has no role fixture", async () => {
  const scenario = structuredClone(world);
  const output = scenario.boards[video]!.cards[0]!.outputs[0]!;
  output.path = "cards/missing-fixture.mp4";
  const isolated = await startFakeServer({ world: scenario });
  try {
    const response = await fetch(`${isolated.url}/videos/${video}/files/${output.path}`, { headers: { range: "bytes=-4" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(readFileSync(join(REPO_ROOT, "packages/fake-server/fixtures/video.mp4")).subarray(-4));
  } finally {
    await isolated.close();
  }
});

it("moves the first rerun card for selection and owner edits; unchanged selections emit nothing", async () => {
  for (const slot of ["captions.style", "meta.title"] as const) {
    const candidate = world.candidates.find((c) => c.video_id === video && c.slot === slot && !c.selected)!;
    expect(candidate).toBeDefined();
    const body = { selections: [{ slot, value: candidate.candidate_id }] };
    const response = await write("PUT", `/videos/${video}/selections`, body);
    expect(response.status).toBe(200);
    const { order } = await response.json();
    const first = rerunSet({ kind: "selection", slot }).cards[0]!;
    const board = await (await fetch(`${fake.url}/videos/${video}/cards`)).json();
    expect(board.cards.find((c: { card: string }) => c.card === first)).toMatchObject({ state: "ready", attempt: 0, order_id: order.id });
    expect(fake.events.filter((e) => e.type === "card.state").at(-1)).toMatchObject({ card: first, to: "ready", attempt: 0 });
    const count = fake.events.length;
    expect((await (await write("PUT", `/videos/${video}/selections`, body)).json()).order).toBeNull();
    expect(fake.events).toHaveLength(count);
  }
  const response = await write("POST", `/videos/${video}/owner-edits`, { kind: "restore", target_id: world.edit_targets[video]![0] });
  expect(response.status).toBe(200);
  await fetch(`${fake.url}/videos/${video}/cards`);
  expect(fake.events.filter((e) => e.type === "card.state").at(-1)).toMatchObject({ card: "cut", to: "ready", attempt: 0 });
});
