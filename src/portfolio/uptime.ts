import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import type { DomainUptime } from '../portfolio-types.ts';

const HTTP_TIMEOUT_MS = 5_000;
const TLS_TIMEOUT_MS = 4_000;
const CACHE_MS = 2 * 60_000;
const PUBLIC_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const PRIVATE_TLDS = new Set(['localhost', 'local', 'internal', 'lan', 'home', 'arpa', 'invalid', 'test']);

const cache = new Map<string, { result: DomainUptime; at: number }>();

/** Returns true only for globally routable unicast IPv4/IPv6 addresses (blocks loopback, RFC1918, link-local, CGNAT, ULA). */
export function isPublicIp(raw: string): boolean {
  const ip = raw.toLowerCase().trim();
  const mappedV4 = ip.startsWith('::ffff:') ? ip.slice(7) : null;
  if (mappedV4) return isPublicIp(mappedV4);

  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return false; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
    if (a === 192 && b === 168) return false; // RFC1918
    if (a === 192 && b === 0) return false; // IETF protocol / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
    if (a >= 224) return false; // multicast / reserved
    return true;
  }
  if (kind === 6) {
    if (ip === '::' || ip === '::1') return false;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return false; // ULA fc00::/7
    if (/^fe[89ab]/i.test(ip)) return false; // link-local fe80::/10
    if (ip.startsWith('ff')) return false; // multicast
    return true;
  }
  return false;
}

/** Resolves a public hostname and returns its first validated public IP, or null if private/loopback/invalid (SSRF defense). */
export async function resolveSafePublicIp(host: string, resolver: (h: string) => Promise<{ address: string }[]> = (h) => lookup(h, { all: true })): Promise<string | null> {
  if (!host || isIP(host) !== 0 || !PUBLIC_HOST_RE.test(host)) return null;
  const tld = host.split('.').pop()?.toLowerCase() ?? '';
  if (PRIVATE_TLDS.has(tld)) return null;
  try {
    const records = await resolver(host);
    if (records.length === 0 || !records.every((r) => isPublicIp(r.address))) return null;
    return records[0]!.address;
  } catch {
    return null;
  }
}

/** Rejects IP literals, private suffixes, and hostnames whose DNS resolves to non-public IPs (SSRF defense). */
export async function isSafePublicHost(host: string, resolver?: (h: string) => Promise<{ address: string }[]>): Promise<boolean> {
  return (await resolveSafePublicIp(host, resolver)) !== null;
}

/** Reads the peer TLS certificate expiration date for `host:443` (pinning to the already-validated IP). Never throws. */
export function probeSslExpiry(host: string, now = Date.now(), connectHost = host): Promise<{ expiresOn: string | null; daysLeft: number | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (expiresOn: string | null, daysLeft: number | null) => {
      if (settled) return;
      settled = true;
      resolve({ expiresOn, daysLeft });
    };
    try {
      const socket = tls.connect({ host: connectHost, port: 443, servername: host, rejectUnauthorized: false });
      socket.setTimeout(TLS_TIMEOUT_MS);
      socket.once('secureConnect', () => {
        try {
          const cert = socket.getPeerCertificate();
          const validTo = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
          if (Number.isFinite(validTo)) {
            const d = new Date(validTo);
            const expiresOn = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
            const daysLeft = Math.floor((validTo - now) / 86_400_000);
            finish(expiresOn, daysLeft);
          } else {
            finish(null, null);
          }
        } catch {
          finish(null, null);
        } finally {
          socket.end();
        }
      });
      socket.once('timeout', () => { socket.destroy(); finish(null, null); });
      socket.once('error', () => { socket.destroy(); finish(null, null); });
    } catch {
      finish(null, null);
    }
  });
}

/**
 * Checks a live public HTTPS host for HTTP status, response latency, and TLS certificate expiration.
 * Blocks private/loopback DNS targets and does not follow cross-host redirects (SSRF protection).
 */
export async function checkDomainUptime(host: string, opts: { refresh?: boolean; now?: number } = {}): Promise<DomainUptime> {
  const cleanHost = host.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
  const now = opts.now ?? Date.now();
  const hit = cache.get(cleanHost);
  if (!opts.refresh && hit && now - hit.at < CACHE_MS) return hit.result;

  const url = `https://${cleanHost}`;
  const publicIp = await resolveSafePublicIp(cleanHost);
  if (!publicIp) {
    return {
      host: cleanHost,
      url,
      ok: false,
      status: null,
      latencyMs: null,
      sslExpiresOn: null,
      sslDaysLeft: null,
      error: 'Blocked non-public host',
      checkedAt: now,
    };
  }

  const started = Date.now();
  const sslPromise = probeSslExpiry(cleanHost, now, publicIp);

  let status: number | null = null;
  let ok = false;
  let error: string | null = null;
  let latencyMs: number | null = null;

  try {
    // Use redirect: 'manual' so a public domain cannot 302-redirect into localhost or cloud metadata IPs.
    let res = await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { 'user-agent': 'yardmaster-uptime/0.12' },
    });
    if (res.status === 405 || res.status === 501) {
      await res.body?.cancel();
      res = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: { 'user-agent': 'yardmaster-uptime/0.12' },
      });
    }
    await res.body?.cancel();
    latencyMs = Date.now() - started;
    status = res.status;
    ok = res.status >= 200 && res.status < 400;
    if (!ok) error = `HTTP ${res.status}`;
  } catch (err) {
    latencyMs = Date.now() - started;
    error = (err as Error).name === 'TimeoutError' ? 'Timed out' : 'Unreachable';
  }

  const ssl = await sslPromise;
  const result: DomainUptime = {
    host: cleanHost,
    url,
    ok,
    status,
    latencyMs,
    sslExpiresOn: ssl.expiresOn,
    sslDaysLeft: ssl.daysLeft,
    error,
    checkedAt: now,
  };
  cache.set(cleanHost, { result, at: now });
  return result;
}
