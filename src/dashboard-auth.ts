import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { MethodName } from './api.ts';
import { NewTaskSchema } from './types.ts';

const COOKIE = '__Host-yardmaster-device';
const COOKIE_ATTRIBUTES = 'Path=/; Secure; HttpOnly; SameSite=Strict';

export const DashboardPairInput = z.strictObject({
  code: z.string().trim().max(64),
  label: z.string().trim().min(1).max(80).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
});

export function dashboardCookie(token: string, maxAge: number): string {
  return `${COOKIE}=${token}; ${COOKIE_ATTRIBUTES}; Max-Age=${maxAge}`;
}

export function dashboardToken(req: IncomingMessage): string {
  const prefix = COOKIE + '=';
  const cookies = req.headers.cookie?.split(';').map(value => value.trim()).filter(value => value.startsWith(prefix)) ?? [];
  return cookies.length === 1 ? cookies[0]!.slice(prefix.length) : '';
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const ipv4 = address.replace(/^::ffff:/, '');
  return address === '::1' || (isIP(ipv4) === 4 && ipv4.startsWith('127.'));
}

function requestOrigin(authority: string | string[] | undefined, protocol: 'http' | 'https'): URL | null {
  if (typeof authority !== 'string' || !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?$/i.test(authority)) return null;
  try { return new URL(`${protocol}://${authority}`); }
  catch { return null; }
}

function localHostname(hostname: string): boolean {
  return hostname === 'localhost' || isLoopbackAddress(hostname.replace(/^\[|\]$/g, ''));
}

export function dashboardOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const authority = /^https:\/\/([^/]+)\/?$/.exec(value)?.[1];
  const url = requestOrigin(authority, 'https');
  if (!url || localHostname(url.hostname)) throw new Error('hub.dashboardOrigin must be a private HTTPS origin, with no path, query, fragment or credentials.');
  return url.origin;
}

export function directDashboardOrigin(req: IncomingMessage): string | null {
  if (!isLoopbackAddress(req.socket.remoteAddress) || Object.keys(req.headers).some(name =>
    name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('tailscale-'))) return null;
  const url = requestOrigin(req.headers.host, 'http');
  return url && localHostname(url.hostname) ? url.origin : null;
}

export function isPrivateDashboardRequest(req: IncomingMessage, origin: string): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) &&
    req.headers.forwarded === undefined && req.headers['tailscale-funnel-request'] === undefined &&
    req.headers['x-forwarded-proto'] === 'https' &&
    requestOrigin(req.headers.host, 'https')?.origin === origin &&
    requestOrigin(req.headers['x-forwarded-host'], 'https')?.origin === origin;
}

export function sameDashboardOrigin(req: IncomingMessage, origin: string, requireOrigin = false): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const supplied = req.headers.origin;
  return supplied === undefined ? !requireOrigin : supplied === origin;
}

const dashboardRpc = new Set<string>([
  'board.status', 'board.queue', 'board.dependencies', 'registry.list', 'events.since', 'owner.t3Overview',
  'task.get', 'task.diff', 'task.logs', 'task.pullRequest', 'task.requestChanges', 'task.setScope',
  'task.add', 'task.control', 'work.finished', 'work.deliver', 'fleet.pause', 'fleet.resume', 'clean.plan', 'clean.run',
  'features.list', 'features.rename', 'features.assign', 'features.scorecard', 'features.digest', 'features.screenshot',
  'portfolio.projects', 'portfolio.addProject', 'portfolio.updateProject', 'portfolio.removeProject', 'portfolio.rescan',
  'portfolio.discover', 'portfolio.vercelProjects', 'portfolio.chats', 'portfolio.renewals', 'portfolio.saveRenewal',
  'portfolio.removeRenewal', 'portfolio.detectRenewals', 'portfolio.dismissDetected', 'portfolio.resetDismissed',
  'portfolio.overview', 'portfolio.project', 'portfolio.connections', 'portfolio.uptime', 'portfolio.capacity',
  'portfolio.rerunWorkflow', 'portfolio.mergePullRequest',
  'onboarding.status', 'onboarding.connect', 'onboarding.initProject',
  'cloud.status',
  'local.status',
] satisfies MethodName[]);

const DashboardTask = NewTaskSchema.pick({ title: true, prompt: true, files: true, tier: true, agent: true, after: true, feature: true, outcome: true, on: true }).strict();
const DashboardAdd = z.strictObject({
  projectId: z.string().min(1),
  tasks: z.array(DashboardTask).length(1),
  createdBy: z.literal('dashboard'),
});
const DashboardControl = z.object({ action: z.enum(['retry', 'cancel', 'stop', 'approve', 'prioritize', 'redirect']), remote: z.never().optional() });
const DashboardCleanup = z.object({ planId: z.string().min(1) });

export function allowsDashboardRpc(method: string, params: unknown): boolean {
  if (!dashboardRpc.has(method)) return false;
  switch (method) {
    case 'task.add': return DashboardAdd.safeParse(params).success;
    case 'task.control': return DashboardControl.safeParse(params).success;
    case 'clean.run': return DashboardCleanup.safeParse(params).success;
    default: return true;
  }
}
