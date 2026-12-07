import type { Board, Registry, YardEvent } from './types';

/**
 * Device-scoped offline storage and safe action queue for the dashboard PWA.
 *
 * Every cached snapshot and queued action is keyed by the paired device identity (`device:<deviceId>`) or `local` on
 * loopback. Signing out, session expiry, or HTTP 401 revocation wipes every `ym-offline:v1:` entry immediately so
 * nothing from a revoked device remains in browser storage.
 */

const PREFIX = 'ym-offline:v1:';
const LAST_DEVICE_KEY = `${PREFIX}last-device`;
const MAX_FEED = 50;
export const MAX_QUEUE = 50;

export interface OfflineStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export interface OfflineDeviceMeta {
  deviceId: string;
  label: string;
  expiresAt: number;
}

export interface OfflineSnapshot {
  savedAt: number;
  choice: string;
  board: Board | null;
  boardAt: number | null;
  registry: Registry | null;
  registryAt: number | null;
  feed: YardEvent[];
  feedAt: number | null;
}

export interface QueuedAction {
  id: string;
  method: string;
  params: Record<string, unknown>;
  label: string;
  queuedAt: number;
  status: 'queued' | 'failed';
  error?: string;
}

export const offlineScope = (mode: 'local' | 'device', deviceId?: string | null): string | null =>
  mode === 'local' ? 'local' : deviceId ? `device:${deviceId}` : null;

const snapshotKey = (scope: string) => `${PREFIX}${scope}:snapshot`;
const queueKey = (scope: string) => `${PREFIX}${scope}:queue`;

function safeGet<T>(storage: OfflineStorage, key: string): T | null {
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function safeSet(storage: OfflineStorage, key: string, value: unknown): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable: offline cache is best-effort and never breaks live UI.
  }
}

export function readLastDevice(storage: OfflineStorage, now = Date.now()): OfflineDeviceMeta | null {
  const meta = safeGet<OfflineDeviceMeta>(storage, LAST_DEVICE_KEY);
  if (!meta || typeof meta.deviceId !== 'string' || !meta.deviceId || typeof meta.label !== 'string') return null;
  if (!Number.isSafeInteger(meta.expiresAt) || meta.expiresAt <= now) {
    clearAllOfflineData(storage, `device:${meta.deviceId}`);
    return null;
  }
  return meta;
}

export function saveLastDevice(storage: OfflineStorage, device: OfflineDeviceMeta): void {
  safeSet(storage, LAST_DEVICE_KEY, { deviceId: device.deviceId, label: device.label, expiresAt: device.expiresAt });
}

export function readOfflineSnapshot(storage: OfflineStorage, scope: string): OfflineSnapshot | null {
  const snap = safeGet<OfflineSnapshot>(storage, snapshotKey(scope));
  if (!snap || typeof snap.savedAt !== 'number') return null;
  return snap;
}

export function saveOfflineSnapshot(storage: OfflineStorage, scope: string, snap: Omit<OfflineSnapshot, 'savedAt'>): void {
  safeSet(storage, snapshotKey(scope), {
    savedAt: Date.now(),
    choice: snap.choice,
    board: snap.board,
    boardAt: snap.boardAt,
    registry: snap.registry,
    registryAt: snap.registryAt,
    feed: snap.feed.slice(0, MAX_FEED),
    feedAt: snap.feedAt,
  });
}

export function readQueuedActions(storage: OfflineStorage, scope: string): QueuedAction[] {
  const list = safeGet<QueuedAction[]>(storage, queueKey(scope));
  if (!Array.isArray(list)) return [];
  return list.filter((item) =>
    item && typeof item.id === 'string' && typeof item.method === 'string' && item.params && typeof item.params === 'object'
    && !Array.isArray(item.params)
    && typeof item.label === 'string' && typeof item.queuedAt === 'number'
    && (item.status === 'queued' || item.status === 'failed')
    && isQueueableAction(item.method, item.params),
  ).slice(0, MAX_QUEUE);
}

export function saveQueuedActions(storage: OfflineStorage, scope: string, actions: readonly QueuedAction[]): void {
  if (!actions.length) {
    try { storage.removeItem(queueKey(scope)); } catch { /* ignore */ }
    return;
  }
  safeSet(storage, queueKey(scope), actions.slice(0, MAX_QUEUE));
}

export function clearAllOfflineData(storage: OfflineStorage, knownScope?: string | null): void {
  try {
    storage.removeItem(LAST_DEVICE_KEY);
    if (knownScope) {
      storage.removeItem(snapshotKey(knownScope));
      storage.removeItem(queueKey(knownScope));
    }
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const toRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(PREFIX)) toRemove.push(k);
      }
      for (const k of toRemove) storage.removeItem(k);
    }
  } catch {
    // Best-effort wipe if storage is restricted.
  }
}

const QUEUEABLE_TASK_CONTROLS = new Set(['retry', 'cancel', 'prioritize', 'redirect']);

/**
 * Only safe, replayable owner actions may be queued offline. Merge approvals (`approve`), live process stops (`stop`),
 * and `fleet.pause` with `stopRunning: true` require a live hub check and are never queued blindly.
 */
export function isQueueableAction(method: string, params: Record<string, unknown>): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  switch (method) {
    case 'task.add':
    case 'fleet.resume':
    case 'features.rename':
    case 'features.assign':
    case 'portfolio.saveRenewal':
    case 'portfolio.removeRenewal':
      return true;
    case 'fleet.pause':
      return params.stopRunning !== true;
    case 'task.control':
      return typeof params.action === 'string' && QUEUEABLE_TASK_CONTROLS.has(params.action);
    default:
      return false;
  }
}

/** Creations without an id are not safe to auto-queue after an ambiguous post-send error (risk of duplicates). */
export function isIdempotentRetryable(method: string, params: Record<string, unknown>): boolean {
  if (!isQueueableAction(method, params)) return false;
  if (method === 'task.add') return false;
  if (method === 'portfolio.saveRenewal' && !params.id) return false;
  return true;
}

export function makeQueueId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
