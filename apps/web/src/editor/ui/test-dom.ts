/** jsdom gaps that Radix needs. Import first in a kit DOM test. */
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

class RO { observe(): void {} unobserve(): void {} disconnect(): void {} }
globalThis.ResizeObserver ??= RO as unknown as typeof ResizeObserver;
const captured = new WeakMap<Element, Set<number>>();
const P = HTMLElement.prototype as HTMLElement & Record<string, unknown>;
P.setPointerCapture = function (this: Element, id: number) { (captured.get(this) ?? captured.set(this, new Set()).get(this)!).add(id); };
P.releasePointerCapture = function (this: Element, id: number) { captured.get(this)?.delete(id); };
P.hasPointerCapture = function (this: Element, id: number) { return captured.get(this)?.has(id) ?? false; };
P.scrollIntoView = function () {};
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;

afterEach(() => { cleanup(); document.body.innerHTML = ''; localStorage.clear(); });
