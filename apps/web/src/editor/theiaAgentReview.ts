import type { EditorProject } from '../../../../contracts/editor.ts';

/** Only this digest goes to the local task store. Hash the ORIGINAL project, before replacing private words
 * or titles. Hashing the sanitized copy could wrongly match two different human edits. Object-key order follows
 * the server's planDigest; array order is significant. Never send original project data as a fallback. */
export async function theiaBaseFingerprint(project: EditorProject): Promise<string | undefined> {
  try {
    if (!globalThis.crypto?.subtle) return undefined;
    const snapshot = JSON.stringify(project, (_key, value: unknown) =>
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { return undefined; } // Normal editing still works; recovery cannot approve an unprovable base.
}
