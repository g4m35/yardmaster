import * as tls from 'node:tls';
import type { DomainUptime } from '../portfolio-types.ts';

const HTTP_TIMEOUT_MS = 5_000;
const TLS_TIMEOUT_MS = 4_000;
const CACHE_MS = 2 * 60_000;

const cache = new Map<string, { result: DomainUptime; at: number }>();

/** Reads the peer TLS certificate expiration date for `host:443`. Never throws. */
export function probeSslExpiry(host: string, now = Date.now()): Promise<{ expiresOn: string | null; daysLeft: number | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (expiresOn: string | null, daysLeft: number | null) => {
      if (settled) return;
      settled = true;
      resolve({ expiresOn, daysLeft });
    };
    try {
      const socket = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false });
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
 * Checks a live HTTPS host for HTTP status, response latency, and TLS certificate expiration.
 * Results are cached for 2 minutes so switching projects stays instant.
 */
export async function checkDomainUptime(host: string, opts: { refresh?: boolean; now?: number } = {}): Promise<DomainUptime> {
  const cleanHost = host.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
  const now = opts.now ?? Date.now();
  const hit = cache.get(cleanHost);
  if (!opts.refresh && hit && now - hit.at < CACHE_MS) return hit.result;

  const url = `https://${cleanHost}`;
  const started = Date.now();
  const sslPromise = probeSslExpiry(cleanHost, now);

  let status: number | null = null;
  let ok = false;
  let error: string | null = null;
  let latencyMs: number | null = null;

  try {
    let res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { 'user-agent': 'yardmaster-uptime/0.12' },
    });
    if (res.status === 405 || res.status === 501) {
      await res.body?.cancel();
      res = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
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
