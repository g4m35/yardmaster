import type { Client } from './api.ts';
import { allows, fleetClient, SavedAccess, savedWorkers, type SavedWorkerCredential } from './fleet-client.ts';
import { relayHubId } from './join-link.ts';
import { machineId } from './paths.ts';

/** Which hub a project here belongs to. One agent connection can serve projects of several hubs. */

export interface HubLink {
  client: Client;
  /** Set when the hub is on another computer, which this one joined for this project. */
  joined: SavedWorkerCredential | null;
}
export interface Hubs { for: (projectId: string | null) => Promise<HubLink> }

export const oneHub = (client: Client): Hubs => ({ for: async () => ({ client, joined: null }) });

/** Saved access that lets agents here use this project's hub. The newest, when there are several. */
export function joinFor(projectId: string | null): SavedWorkerCredential | null {
  if (!projectId) return null;
  return savedWorkers(machineId()).joined.filter((j) => j.projectId === projectId && allows(j, 'agents')).sort((a, b) => b.expiresAt - a.expiresAt)[0] ?? null;
}

/** `ym pair join --private-network` asked about a plain address when it was saved. */
export const joinedClient = (j: SavedWorkerCredential): Client => fleetClient(j.hub, new SavedAccess(j), { hubKey: j.hubKey, privateNetwork: true });

/** A connection through a relay counts there, so tools that are called again soon keep it open for a while. */
async function linger(j: SavedWorkerCredential, ms: number): Promise<void> {
  if (!j.hubKey || !relayHubId(j.hub)) return;
  const { machineChannel } = await import('./machine-channel.ts');
  machineChannel(j.hub, j.hubKey).lingerMs = ms;
}

/** The projects this computer joined, and its own hub for all others. `local` throws when there must not be one here. */
export function hubsHere(local: (projectId: string | null) => Promise<Client>, opts: { lingerMs?: number } = {}): Hubs {
  const clients = new Map<string, Client>();
  return {
    async for(projectId) {
      // Read again each time: joining, leaving and new access happen while this runs.
      const joined = joinFor(projectId);
      if (!joined) return { client: await local(projectId), joined: null };
      let client = clients.get(joined.token);
      if (!client) {
        clients.set(joined.token, client = joinedClient(joined));
        if (opts.lingerMs) await linger(joined, opts.lingerMs);
      }
      return { client, joined };
    },
  };
}
