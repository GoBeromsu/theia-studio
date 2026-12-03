/** The person at this Mac confirms a live public switch in a native dialog. A browser checkbox alone can be sent by any
 * local process; this dialog cannot. Text reaches AppleScript as an argument, never as script source. */
import { execFile } from 'node:child_process';

export interface OwnerQuestion { title: string; channelTitle: string }
export type OwnerConfirm = (q: OwnerQuestion) => Promise<boolean>;
const OK = '공개';
const SCRIPT = ['on run argv', `display dialog (item 1 of argv) with title "Theia" buttons {"취소", "${OK}"} default button "취소" cancel button "취소" with icon caution giving up after 120`, 'end run'];

export const nativeOwnerConfirm: OwnerConfirm = (q) => new Promise((resolve) => {
  if (process.platform !== 'darwin') return resolve(false);
  const text = `이 영상을 YouTube에 공개합니다.\n\n제목: ${q.title.slice(0, 100)}\n채널: ${q.channelTitle.slice(0, 100)}\n\n누구나 볼 수 있게 됩니다.`;
  try {
    execFile('/usr/bin/osascript', [...SCRIPT.flatMap((line) => ['-e', line]), '--', text], { timeout: 130_000 }, (error, stdout) =>
      resolve(!error && stdout.includes(`button returned:${OK}`) && !stdout.includes('gave up:true')));
  } catch { resolve(false); }
});
