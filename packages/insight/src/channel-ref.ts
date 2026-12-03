// Channel registration input (C7 ChannelRegister.channel): a channel URL, an @handle or a UC id. No Chrome
// extension; channels are registered by pasting (plan section 3).
const UC_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^@?([A-Za-z0-9._\-\u00b7\u3131-\u318e\uac00-\ud7a3]{1,100})$/u;

export type ChannelRef = { id: string } | { handle: string };

export function parseChannelRef(input: string): ChannelRef | null {
  const text = input.trim();
  if (UC_ID.test(text)) return { id: text };
  if (text.startsWith("@")) {
    const m = HANDLE.exec(text);
    return m ? { handle: `@${m[1]}` } : null;
  }
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
  const [first, second] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (first === "channel" && second && UC_ID.test(second)) return { id: second };
  if (first?.startsWith("@")) {
    const m = HANDLE.exec(first);
    return m ? { handle: `@${m[1]}` } : null;
  }
  return null;
}
