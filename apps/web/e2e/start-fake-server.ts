// Screen scenarios use the shared, schema-validating fake server, not a second HTTP implementation.
import { startFakeServer } from "../../../packages/fake-server/src/server.ts";
import { loadWorld } from "../../../packages/fake-server/src/world.ts";
import * as fx from "./fixtures.ts";

const world = loadWorld();
const v = fx.video();
v.id = fx.VIDEO_ID;
v.draft_gate = fx.draftGate();
v.approval_gate = "ready";
const bundle = fx.approvalBundle();
bundle.video_id = v.id;
bundle.gate = "ready";
world.videos = [v];
world.settings = fx.settings();
world.bundles = { [v.id]: bundle };
world.blockers = bundle.blockers.map((view) => ({ video_id: v.id, view }));
world.confirmations = fx.confirmations();
world.boards = { [v.id]: {
  cards: Object.entries(fx.CARD_STATES).map(([card, state], i) => ({
    id: fx.eid("card", i + 1), video_id: v.id, card: card as keyof typeof fx.CARD_STATES, state,
    attempt: state === "blocked" ? 0 : 1, order_id: fx.eid("ord", 1), outputs: [], open_blockers: [],
    usage: { calls: 1, wait_ms: 0 }, updated_at: fx.T0,
  })), gates: [],
} };
world.selections = { [v.id]: [] };
world.edit_targets = { [v.id]: [] };
world.insight.channels = fx.referenceChannels();
world.insight.my_videos = fx.myVideos();
world.insight.channel_suggestions = fx.suggestions();
const newChannel = { ...fx.referenceChannels()[0]!, id: fx.eid("ch", 2), youtube_channel_id: "UCnewrefxxxxxxxxxxxxxxxx", title: "newref", handle: "@newref", video_count: 3 };
const catalogChannels = [
  ...world.insight.channels, newChannel,
  ...fx.suggestions().filter((s) => !s.registered).map((s, i) => ({ ...newChannel, id: fx.eid("ch", i + 3), youtube_channel_id: s.youtube_channel_id, title: s.title, handle: null })),
];
world.insight.catalog = Object.fromEntries(catalogChannels.map((channel) => [channel.youtube_channel_id, {
  channel, ref_videos: fx.refVideos(channel.id, channel.video_count).map((r, i) => ({ ...r, score: i === 0 ? 6 : r.score })),
}]));
world.insight.discover = { used_today: 0, units: { search: 100, seed: 0 } };
const fake = await startFakeServer({ port: Number(process.argv[2]), world });
console.log(`shared fake server listening on ${fake.url}`);
const stop = () => void fake.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
