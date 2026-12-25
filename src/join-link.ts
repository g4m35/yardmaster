/**
 * A join link: https://RELAY/h/HUBID#CODE.HUBKEY. What follows # stays on this computer: the code goes to the hub only
 * inside the connection that HUBKEY protects.
 */
export interface JoinLink { hub: string; code: string; hubKey: string }

const RELAY_PATH = /^\/h\/([a-z0-9-]{8,64})$/;
export const HUB_KEY = /^[A-Za-z0-9_-]{43}$/;

/** The hub's id when this address goes through a relay, else null. */
export function relayHubId(hub: string): string | null {
  return RELAY_PATH.exec(new URL(hub).pathname)?.[1] ?? null;
}

export const relayAddress = (relay: string, hubId: string): string => `${relay}/h/${hubId}`;
export const joinLink = ({ hub, code, hubKey }: JoinLink): string => `${hub}#${code}.${hubKey}`;

/** Never repeats the link: it may be a real one with a small mistake in it. */
export function parseJoinLink(text: string): JoinLink {
  const m = /^(https?:\/\/[^\s#?]+)#(ymi_[A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(text.trim());
  if (!m || !URL.canParse(m[1]!) || !relayHubId(m[1]!)) {
    throw new Error('That is not a complete join link. Copy it again from "ym pair invite" on your hub computer, and keep the quotes around it.');
  }
  return { hub: m[1]!, code: m[2]!, hubKey: m[3]! };
}

/** Binds a connection to one hub and one version of the protocol. */
export const machinePrologue = (hubId: string): Buffer => Buffer.from(`yardmaster-machine/1\n${hubId}`);
