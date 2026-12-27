import type { YardEvent } from './types';

/**
 * Live updates through the relay. The relay sleeps while nothing happens, so the page asks whether the connection is
 * alive with a text the relay's platform answers without waking it.
 */

export type LiveMessage =
  | { type: 'hello' }
  | { type: 'changed' }
  | { type: 'hub'; online: boolean }
  | { type: 'events'; events: YardEvent[]; activity: { id: string; text: string }[]; refresh: boolean };

/** How a connection ended: the device's access is over, the hub is away, it never opened, or it dropped. */
export type LiveEnd = 'session-ended' | 'hub-away' | 'failed' | 'lost';

export const LIVE_PING_MS = 25_000;
const PONG_WITHIN_MS = 10_000;
const OPEN_WITHIN_MS = 12_000;
const PING = '{"type":"ping"}';

const list = <T>(value: unknown, valid: (item: Record<string, unknown>) => boolean): T[] =>
  Array.isArray(value) ? value.filter((item) => !!item && typeof item === 'object' && valid(item as Record<string, unknown>)) as T[] : [];

export function parseLive(text: string): LiveMessage | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const { type, online, refresh, events, activity } = raw as Record<string, unknown>;
  if (type === 'hello' || type === 'changed') return { type };
  if (type === 'hub') return { type, online: online === true };
  if (type !== 'events') return null;
  return {
    type, refresh: refresh === true,
    events: list(events, (e) => typeof e.id === 'number' && typeof e.message === 'string'),
    activity: list(activity, (a) => typeof a.id === 'string' && typeof a.text === 'string'),
  };
}

/** Listens until the connection ends or `signal` aborts it. */
export function listenLive(signal: AbortSignal, onMessage: (message: LiveMessage) => void): Promise<LiveEnd> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try { ws = new WebSocket(new URL('/api/live', location.href).href.replace(/^http/, 'ws')); }
    catch { resolve('failed'); return; }
    let greeted = false;
    let deadline = setTimeout(() => finish('failed'), OPEN_WITHIN_MS);
    const ping = setInterval(() => {
      if (!greeted) return;
      clearTimeout(deadline);
      deadline = setTimeout(() => finish('lost'), PONG_WITHIN_MS);
      try { ws.send(PING); } catch { finish('lost'); }
    }, LIVE_PING_MS);
    const abort = () => finish('lost');
    let done = false;
    function finish(end: LiveEnd) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearInterval(ping);
      signal.removeEventListener('abort', abort);
      // Closing a dead connection can hang, so nothing waits for it.
      try { ws.close(); } catch { /* Already gone. */ }
      resolve(end);
    }
    signal.addEventListener('abort', abort);
    ws.addEventListener('message', (event: MessageEvent) => {
      if (done) return;
      clearTimeout(deadline);
      const message = parseLive(String(event.data));
      if (!message) return;
      greeted = true;
      onMessage(message);
    });
    ws.addEventListener('close', (event: CloseEvent) => finish(event.code === 4401 ? 'session-ended' : event.code === 4503 ? 'hub-away' : greeted ? 'lost' : 'failed'));
    ws.addEventListener('error', () => finish(greeted ? 'lost' : 'failed'));
  });
}
