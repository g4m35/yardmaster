import type { Board } from './types';

/** Why the page has no answer. The first three come from the relay, which says nothing else about the hub. */
export type HubProblem = 'hub_offline' | 'hub_timeout' | 'hub_disconnected' | 'unreachable' | 'server';

const RELAY_CODES = new Set<unknown>(['hub_offline', 'hub_timeout', 'hub_disconnected']);

/** The problem behind a failed answer: the relay's code when it sent one. */
export async function problemOf(res: Response): Promise<HubProblem> {
  const body = await res.json().catch(() => null) as { code?: unknown } | null;
  return RELAY_CODES.has(body?.code) ? body!.code as HubProblem : 'server';
}

/** The hub computer's name, from the board this page read last. */
export function hubComputer(board: Board | null): string | null {
  return board?.machines?.find((m) => m.isHub)?.name.replace(/ \(hub\)$/, '') || null;
}

/** What a person on another device can know and do. It never says "this computer", which would be the wrong one. */
export function remoteProblem(problem: HubProblem, computer: string | null): { title: string; text: string } {
  const name = computer ?? 'Your hub computer';
  switch (problem) {
    case 'hub_timeout':
      return { title: `${name} is not answering`, text: 'It is slow to answer, asleep or offline. This page keeps trying.' };
    case 'server':
      return { title: `${name} is not answering`, text: 'Yardmaster may not be running there. This page keeps trying.' };
    case 'unreachable':
      return typeof navigator !== 'undefined' && navigator.onLine === false
        ? { title: 'This device is offline', text: 'Connect it to the internet. This page then updates by itself.' }
        : { title: 'Your dashboard link did not answer', text: 'Check this device’s internet connection. This page keeps trying.' };
    default:
      return { title: `${name} is offline`, text: 'It may be asleep, or Yardmaster is not running there. This page updates by itself when it is back.' };
  }
}
