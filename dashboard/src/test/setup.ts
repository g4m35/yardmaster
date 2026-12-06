import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { forgetChanges } from '@/app/ChangeView';
import { clearDrafts } from '@/lib/drafts';
import { forgetScreenshots } from '@/lib/features';
import { forgetPanels } from '@/lib/panels';

// jsdom drives animation frames from an interval it starts on demand, with whatever setInterval is current, and stops
// when no frame is pending. One started while a test fakes timers dies when real timers return, and jsdom never starts
// another: Motion's exit animations then never finish and dialogs never leave for the rest of the file. A frame always
// pending from here, where timers are real, keeps the one real interval alive for the whole file.
const nextFrame = window.requestAnimationFrame.bind(window);
const keepFramesRunning = () => { nextFrame(keepFramesRunning); };
keepFramesRunning();

// jsdom has no layout. These stand in for the browser APIs Arc's components measure with.
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;
class IntersectionObserverStub { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
globalThis.IntersectionObserver ??= IntersectionObserverStub as unknown as typeof IntersectionObserver;
const media = new Map<string, boolean>();
const mediaListeners = new Map<string, Set<() => void>>();
/** Changes what a media query reports and tells the page, like resizing the window across a breakpoint. */
export function setMedia(query: string, matches: boolean) {
  media.set(query, matches);
  for (const listener of mediaListeners.get(query) ?? []) listener();
}
window.matchMedia = ((query: string) => ({
  get matches() { return media.get(query) ?? false; },
  media: query, onchange: null,
  addEventListener(_: string, fn: () => void) { mediaListeners.set(query, (mediaListeners.get(query) ?? new Set()).add(fn)); },
  removeEventListener(_: string, fn: () => void) { mediaListeners.get(query)?.delete(fn); },
  addListener() {}, removeListener() {}, dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia;
Element.prototype.scrollIntoView ??= function scrollIntoView() {};
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};
window.HTMLElement.prototype.scrollTo ??= function scrollTo() {};
window.scrollTo = () => {};

afterEach(() => { cleanup(); clearDrafts(); forgetScreenshots(); forgetPanels(); forgetChanges(); media.clear(); localStorage.clear(); vi.useRealTimers(); });
