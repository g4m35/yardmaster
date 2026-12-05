import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import * as z from 'zod/v4';
import { agentSettings, deepMerge, loadGlobalConfigRaw, LocalProviderSchema, resolveConfig, routingFor, TIERS, type AgentSettings, type Config, type LocalProvider } from './config.ts';
import { paths } from './paths.ts';
import { arr, obj } from './adapters/types.ts';
import { cleanEnv } from './proc.ts';
import { acquireHubLock, HubAlreadyRunning } from './hublock.ts';

export const LOCAL_ENDPOINTS: Record<LocalProvider, string> = {
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234',
  llamacpp: 'http://127.0.0.1:8080',
  'openai-compatible': 'http://127.0.0.1:8000',
};

/** Return the normalized base URL, without a trailing slash or OpenAI's /v1 prefix. */
export function validateLocalEndpoint(endpoint: string, allowRemote = false): string {
  let url: URL;
  try { url = new URL(endpoint); }
  catch { throw new Error('Local model endpoint must be an absolute HTTP or HTTPS URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Local model endpoint must be an HTTP or HTTPS URL without credentials, a query or a fragment.');
  }
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'));
  if (!loopback && !allowRemote) throw new Error('Local model endpoint must be loopback unless allowRemoteEndpoint is enabled.');
  if (!loopback && url.protocol !== 'https:') throw new Error('Remote model endpoints require HTTPS.');
  return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
}

export function hasLocalConfiguration(settings: AgentSettings): boolean {
  return Boolean(settings.provider || settings.endpoint?.trim() || Object.values(settings.models).some(model => model.trim())
    || process.env.YARDMASTER_LOCAL_URL?.trim() || process.env.YARDMASTER_LOCAL_MODEL?.trim());
}

export function localModelFor(settings: AgentSettings, model?: string | null): string | null {
  return [model, settings.models.standard, settings.models.strong, settings.models.cheap, process.env.YARDMASTER_LOCAL_MODEL]
    .find(value => value?.trim())?.trim() ?? null;
}

interface EndpointOptions {
  provider?: LocalProvider;
  endpoint?: string;
  allowRemoteEndpoint?: boolean;
}

export function localTarget(settings: EndpointOptions, overrides: EndpointOptions = {}) {
  const provider = overrides.provider ?? settings.provider ?? 'openai-compatible';
  const envEndpoint = process.env.YARDMASTER_LOCAL_URL?.trim() || undefined;
  const endpoint = overrides.endpoint ?? (overrides.provider ? undefined : settings.endpoint ?? envEndpoint) ?? LOCAL_ENDPOINTS[provider];
  return { provider, endpoint: validateLocalEndpoint(endpoint, overrides.allowRemoteEndpoint ?? settings.allowRemoteEndpoint) };
}

export interface LocalServer {
  provider: LocalProvider;
  endpoint: string;
  reachable: boolean;
  models: string[];
  error?: string;
}

interface ProbeOptions extends EndpointOptions {
  provider: LocalProvider;
  endpoint: string;
  apiKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function probeLocalProvider(opts: ProbeOptions): Promise<LocalServer> {
  let endpoint: string;
  try { endpoint = validateLocalEndpoint(opts.endpoint, opts.allowRemoteEndpoint); }
  catch (err) { return { endpoint: '', provider: opts.provider, reachable: false, models: [], error: (err as Error).message }; }
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 1500);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const request = async (path: string, collection: string, name: string) => {
    const response = await fetch(endpoint + path, {
      signal, redirect: 'error', headers: opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {},
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status} from ${path}`);
    }
    const entries = obj(await response.json())[collection];
    if (!Array.isArray(entries)) throw new Error(`Unexpected model list from ${path}`);
    return [...new Set(arr(entries).map(entry => obj(entry)[name]).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  };
  try {
    const models = opts.provider === 'ollama'
      ? await request('/api/tags', 'models', 'name').catch(() => request('/v1/models', 'data', 'id'))
      : await request('/v1/models', 'data', 'id');
    return { provider: opts.provider, endpoint, reachable: true, models };
  } catch (err) {
    const error = signal.aborted ? 'Model probe timed out or was canceled.' : (err as Error).message;
    return { provider: opts.provider, endpoint, reachable: false, models: [], error };
  }
}

export async function discoverLocalModels(config: Config, opts: EndpointOptions & { timeoutMs?: number } = {}) {
  const settings = agentSettings(config, 'local');
  const hasSettings = hasLocalConfiguration(settings);
  const overridden = Boolean(opts.provider || opts.endpoint);
  const configured = hasSettings || overridden;
  const defaults = Object.entries(LOCAL_ENDPOINTS) as [LocalProvider, string][];
  const probes = new Map<string, Promise<LocalServer>>();
  const probe = (provider: LocalProvider, endpoint: string, allowRemoteEndpoint = false, apiKey?: string) => {
    const key = `${provider} ${endpoint}`;
    const pending = probes.get(key);
    if (pending) return pending;
    const result = probeLocalProvider({ provider, endpoint, allowRemoteEndpoint, apiKey, timeoutMs: opts.timeoutMs });
    probes.set(key, result);
    return result;
  };
  const configuredProbe = (overrides: EndpointOptions, apiKey?: string) => {
    try {
      const target = localTarget(settings, overrides);
      return probe(target.provider, target.endpoint, overrides.allowRemoteEndpoint ?? settings.allowRemoteEndpoint, apiKey);
    } catch (err) {
      const provider = overrides.provider ?? settings.provider ?? 'openai-compatible';
      return Promise.resolve<LocalServer>({ provider, endpoint: '', reachable: false, models: [], error: (err as Error).message });
    }
  };
  const apiKey = settings.apiKeyEnv ? cleanEnv({}, { agent: 'local', apiKeyEnv: settings.apiKeyEnv })[settings.apiKeyEnv] : undefined;
  const saved = hasSettings ? configuredProbe({}, apiKey) : undefined;
  // A different CLI target never receives the configured endpoint's credential.
  const selected = overridden ? configuredProbe(opts) : hasSettings && opts.allowRemoteEndpoint !== undefined ? configuredProbe(opts, apiKey) : saved;
  for (const [provider, endpoint] of defaults) probe(provider, endpoint);
  const [status, detectedServers] = await Promise.all([
    selected,
    Promise.all(probes.values()),
  ]);
  return {
    configured, enabled: settings.enabled, endpoint: status?.endpoint || null, provider: status?.provider ?? null,
    reachable: status?.reachable ?? false, models: status?.models ?? [], detectedServers,
    ...(status?.error ? { error: status.error } : {}),
  };
}

export const LocalConfigureSchema = z.strictObject({
  enabled: z.boolean().optional(),
  provider: LocalProviderSchema.optional(),
  endpoint: z.string().trim().min(1).max(2048).optional(),
  models: z.strictObject({
    cheap: z.string().trim().min(1).max(512).optional(),
    standard: z.string().trim().min(1).max(512).optional(),
    strong: z.string().trim().min(1).max(512).optional(),
  }).optional(),
  allowRemoteEndpoint: z.boolean().optional(),
  includeInRouting: z.boolean().optional(),
  includeInReviewers: z.boolean().optional(),
  maxParallel: z.number().int().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

function setMembership(agents: string[], include: boolean): string[] {
  if (!include) return agents.filter(agent => agent !== 'local');
  return agents.includes('local') ? agents : [...agents, 'local'];
}

export async function localModelStatus(config: Config) {
  const status = await discoverLocalModels(config);
  const settings = agentSettings(config, 'local');
  return {
    ...status,
    settings: { ...settings, endpoint: status.endpoint ? settings.endpoint : undefined },
    routingTiers: TIERS.filter(tier => routingFor(config, tier).includes('local')),
    includeInRouting: TIERS.some(tier => routingFor(config, tier).includes('local')),
    includeInReviewers: config.review.reviewers.includes('local'),
  };
}

function saveLocalModelConfig(file: string, { includeInRouting, includeInReviewers, ...settings }: z.output<typeof LocalConfigureSchema>): Config {
  const raw = loadGlobalConfigRaw();
  const current = resolveConfig([raw]);
  const changes: Record<string, unknown> = {};
  if (Object.keys(settings).length) changes.agents = { local: settings };
  if (includeInRouting !== undefined) {
    changes.routing = Object.fromEntries(TIERS.map(tier => [tier, setMembership(routingFor(current, tier), includeInRouting)]));
  }
  if (includeInReviewers !== undefined) {
    changes.review = { reviewers: setMembership(current.review.reviewers, includeInReviewers) };
  }
  const next = deepMerge(raw, changes);
  const config = resolveConfig([next]);
  const local = agentSettings(config, 'local');
  if (local.enabled || local.endpoint) localTarget(local);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(next, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
  return config;
}

export async function updateLocalModelConfig(patch: z.input<typeof LocalConfigureSchema>): Promise<Config> {
  const checked = LocalConfigureSchema.parse(patch);
  const file = paths.globalConfig();
  // Serialize CLI and hub edits so each merges the latest settings before its atomic replacement.
  for (let attempt = 0; ; attempt++) {
    let release: () => void;
    try { release = await acquireHubLock(`${file}.lock`); }
    catch (err) {
      if (!(err instanceof HubAlreadyRunning)) throw err;
      if (attempt === 4) throw new Error('Another process is updating local model configuration. Try again.');
      await delay(25 * (attempt + 1));
      continue;
    }
    try { return saveLocalModelConfig(file, checked); }
    finally { release(); }
  }
}
