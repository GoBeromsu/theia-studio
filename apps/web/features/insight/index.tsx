// /insight: the meta layer screens (WS6a part): reference channels with scores, channel discovery, my channel with
// charts and diagnosis. All data comes from /insight/* (WS7a) through C7 REST and SSE insight.job.
import { useApi } from "../../src/lib/useApi.ts";
import type { InsightChannelList } from "@studio/contracts";
import { Discovery } from "./Discovery.tsx";
import { MyChannel } from "./MyChannel.tsx";
import { ReferenceChannels } from "./ReferenceChannels.tsx";

export default function InsightScreen() {
  const channels = useApi<InsightChannelList>("/insight/channels");
  return (
    <section>
      <h1>메타 레이어</h1>
      <ReferenceChannels channels={channels} />
      <Discovery channels={channels} />
      <MyChannel />
    </section>
  );
}
