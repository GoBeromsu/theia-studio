import { ffBase, mediaTool } from './media-tools.ts';

let vtProbe: { at: number; ok: Promise<boolean> } | null = null;
/** Is the hardware H.264 encoder usable? One tiny real encode; "yes" is remembered, "no" for a minute. */
export function videotoolboxAvailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  if (vtProbe && (vtProbe.at === 0 || Date.now() - vtProbe.at < 60_000)) return vtProbe.ok;
  const probe = { at: Date.now(), ok: mediaTool('ffmpeg',[...ffBase,'-f','lavfi','-i','color=black:s=320x240:r=30:d=0.2','-c:v','h264_videotoolbox','-b:v','1M','-f','null','-'],{timeoutMs:20_000})
    .then(() => { probe.at = 0; return true; }, () => false) };
  return (vtProbe = probe).ok;
}
/** CUTROOM_ENCODER=x264 forces the reference encoder for every export. Under a test runner 'auto' also means
 * x264, because hardware output is not bit-stable and tests compare pixels; an explicit request still applies. */
export const forcedX264 = () => process.env.CUTROOM_ENCODER === 'x264';
