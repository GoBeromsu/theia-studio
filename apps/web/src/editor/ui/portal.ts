import { useLayoutEffect, useState } from 'react';

let host: HTMLElement | null = null;
/** The layer Radix portals render into: a zero-size child of the mounted `.ed-app`, so portalled content inherits the
 * theme tokens (they are defined on `.ed-app`, not on :root) and the scoped Tailwind utilities. Falls back to <body>
 * outside the editor (tests). Re-created when the editor root is replaced. */
export function portalContainer(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): HTMLElement | null {
  if (!doc) return null;
  if (host?.isConnected && host.ownerDocument === doc) return host;
  const root = doc.querySelector<HTMLElement>('.ed-app');
  if (!root) return doc.body;
  host = root.querySelector<HTMLElement>(':scope > .ed-portal');
  if (!host) {
    host = doc.createElement('div');
    host.className = 'ed-portal';
    host.setAttribute('data-ed-portal', '');
    root.appendChild(host);
  }
  return host;
}
/** Portal target for a kit overlay. Undefined on the first render (the editor root may not be in the document yet). */
export function usePortalContainer(): HTMLElement | undefined {
  const [el, setEl] = useState<HTMLElement | undefined>(undefined);
  useLayoutEffect(() => {
    const next = portalContainer() ?? undefined;
    setEl((prev) => (prev === next ? prev : next));
  });
  return el;
}
