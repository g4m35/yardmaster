import { relayHubId } from './join-link.ts';

/**
 * Every request to a hub goes through here: sealed through the relay for a relay address, an ordinary request
 * otherwise. Redirects are refused, because they would carry a credential to an address nobody chose.
 */
export async function hubFetch(hub: string, path: string, init: RequestInit, hubKey?: string): Promise<Response> {
  if (!relayHubId(hub)) return fetch(`${hub}${path}`, { ...init, redirect: 'error' });
  // Sent as an ordinary request, a code or credential would be readable by whoever runs the relay.
  if (!hubKey) throw new Error('This address goes through a relay, so it needs a join link. Run ym pair invite on your hub computer, and use the link it prints.');
  // Loaded only here: hooks and local commands never need it.
  const { machineChannel } = await import('./machine-channel.ts');
  return machineChannel(hub, hubKey).fetch(path, init);
}
