import type { YouTubeRead } from '@studio/contracts';
import type { Publishing } from '@studio/publishing';
import { mediaError } from './media-tools.ts';

export const validChannelId = (value: unknown): value is string => typeof value === 'string' && /^UC[A-Za-z0-9_-]{22}$/.test(value);
export function requireChannelId(value: unknown): string {
  if (!validChannelId(value)) throw mediaError(409, 'channel_required', '실제 업로드 전에 대상 채널을 조회하고 확인해 주세요.');
  return value;
}

/** Only the channel authenticated by the publishing provider; never a client-selected search or cached name. */
export async function readEditorChannel(publishing: Publishing) {
  let channel: Awaited<ReturnType<YouTubeRead['getChannel']>>;
  try { channel = await publishing.readFor('readback').getChannel({mine:true}); }
  catch {
    throw mediaError(503, 'channel_lookup_failed', '채널을 조회하지 못했습니다. YouTube 연결과 OAuth 권한, API 요청 한도를 확인한 뒤 다시 시도해 주세요.');
  }
  if (!channel || !validChannelId(channel.id) || typeof channel.title !== 'string' || !channel.title.trim())
    throw mediaError(409, 'channel_missing', '현재 인증으로 확인할 수 있는 YouTube 채널이 없습니다. 업로드할 채널로 다시 인증해 주세요.');
  return { channelId: channel.id, title: channel.title };
}
